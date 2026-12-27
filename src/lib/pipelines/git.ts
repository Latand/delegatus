import { automaticPublication, retryRequired, settlePublicationGate, validRetry } from "./publicationGrant";
import { proactivePipelineExecutionError } from "@/lib/tasks/proactiveExecution";
import { isPublicationPreparationInvocation } from "./publicationInvocation";
export { isPublicationPreparationInvocation } from "./publicationInvocation";
import { APP_PUSH_RETRY_WINDOW_MS, APP_PUSH_WINDOW_ENDED_REASON } from "./publicationHistory";
import { isolateWorktreeDependencies, prepareWorktreeDependencies } from "./worktreeDependencies";
import { dependencyInstallFailure, prepareLockedDependencies } from "./lockedDependencies";
import { stateDir } from "@/lib/configDir";
import { shortId } from "@/lib/shortIds";
export { preparePipelineSetup } from "./setupRecipe";
import { publicationEnvironmentFailure, publicationFailurePhase, publicationPrivacyCommitContent, publicationPrivacyConfigurationFault, publicationPrivacyRefusal } from "./publicationHistory";
export { publicationFailurePhase } from "./publicationHistory";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { defaultPipCacheDir, packageCacheDefaults } from "@/lib/packageCacheEnv";
import path from "node:path";
import { realExec, type ExecPort, type ExecResult } from "@/lib/workflows/provision";
import { controllerCommitIdentityEnv } from "@/lib/git/controllerCommitIdentity";
import { COMMIT_ACCOUNT_REFUSAL, resolveForgeCommitAccount } from "@/lib/git/forgeCommitAccount";
import { repositoryCommitIdentity, repositoryHasPrivacyPolicy, type RepositoryCommitIdentity } from "@/lib/git/repositoryCommitIdentity";
import { canonicalSensitiveText } from "@/lib/privacy/canonicalText";
import { compactSensitiveText, staticSensitiveClasses } from "@/lib/privacy/staticDetectors";
import { mailboxPattern } from "@/lib/privacy/mailbox";
import publicationFingerprints from "../../../scripts/privacy-known-value-fingerprints.json";
import { engineForgeWriteEnv } from "@/lib/git/agentForgeCredentials";
import { PUBLICATION_TRANSPORT_MS, PRIVACY_SLOT_UNAVAILABLE, consumePublicationCheckReceipt, installedPrivacyAdmission, writePublicationCheckReceipt, publicationCheckBinding, publicationPreparationVersion, readPublicationCheckReceipt, supportsPublicationFeature, type PublicationPrivacySlot } from "@/lib/git/publicationCheckReceipt";
import { networkFailureIsTransient } from "@/lib/git/transientFailure";
import { githubCiDecidesSetting } from "@/lib/projects/settings";
import { projectIdentityFromRemote, localRepositoryProjectId } from "@/lib/projects/identity";
import { procBackend } from "@/lib/proc";
import { tryLockFenceExclusive } from "@/runtime-host/fenceLock";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { redactBounded, redactMonitorText } from "@/lib/monitor/redact";
import { deliveryJournal, deliveryOwnerError, findPipelineRecord, pipelineArtifactsDir, pipelineDeliveryLookup, withDeliveryMutationAsync } from "./store";

import { clipPublicationText, keepPublicationRefusal, publicationRecordText } from "./publicationRefusal";
import { decisiveRefusal, pipelineCommitDestination, publicationApp403, publicationDeadlineKind, publicationFrozenInstallFailure, publicationTransportLine, PUBLICATION_MEMORY_DEFERRAL } from "./publication";
import type { Pipeline, PipelinePublicationFailure, PipelinePublicationResult } from "./types";
import { pathIsDeclaredOutput } from "./stageAccess";
import { PUBLICATION_PENDING_DETAIL, settleContinuationDetail } from "./headContinuation";
import { readWorktreeProvenance, recordWorktreeProvenance } from "./worktreeProvenance";
import { CpuContainmentUnavailable, wrapWorkCommand } from "@/lib/runtime/cpuPlacement";
import { cpuPriorityEnv } from "@/lib/runtime/cpuPriority";
import { instanceCpuPrioritySource } from "@/lib/runtime/cpuAdmissionScope";
import { newPublicationLaunchProof, stampPublicationPreparer, type PublicationPreparerStamp } from "@/lib/runtime/publicationLaunch";
import { configuredGateLockDirectory, PUBLICATION_LAUNCH_PROOF_ENV } from "@/lib/runtime/cpuAdmission";
import { installedGateAdmissionEnv } from "@/lib/runtime/agentSignalSandbox";
import { isCpuPressureDetail, machineCpuPressureGate, machineCpuPressurePollMs, waitForCpuPressure } from "@/lib/runtime/cpuPressure";
import { lessonPublicationEnv, RoleMemoryRefusal } from "@/lib/memory/roleStore";
import { privacyFailureOf } from "@/lib/memory/privacyFailure";
import { CONTROLLER_ARTIFACT_GIT_PATHS, CONTROLLER_ARTIFACT_PATHSPECS, protectExistingControllerArtifacts } from "./controllerArtifacts";
import { DEFAULT_PUBLICATION_PUSH_MS, PIPELINE_PUBLICATION_PUSH_MS, PUBLICATION_PACK_MARGIN_MS, PUBLICATION_TRANSPORT_HOOK_MS, publicationHookDeadline, publicationPushBudgetMs } from "./gateBudget";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { performanceSpans } from "@/lib/performanceSpans";
import { cpuWaitBudget, cpuWaitElapsed, cpuWaitConfirmedElapsed, CPU_WAIT_MAX_ENTRIES, CPU_WAIT_MAX_TOTAL_BYTES, CPU_WAIT_UNKNOWN_RECOVERY_MS } from "@/lib/runtime/cpuAdmissionBudget";

export type PreservedProvisionRef = { ref: string; sha: string; unpublishedCommits: number };
export type PipelineGitResult = ({ ok: true; sha: string; baseBranch?: string } | { ok: false; error: string }) & {
  /** A bounded privacy metadata rewrite was proven from the published ancestor. */
  metadataRewrite?: true;
  preservedLocalRef?: PreservedProvisionRef;
  /** The controller must retry this committing attempt after collecting fresh evidence. */
  deferred?: true;
  /** The controller deadline expired before Git could commit; no file refusal. */
  commitTimeout?: true;
  /** A cancelled child with no hook diagnostic; custody is re-read on retry. */
  commitCancelled?: true;
  /** Set when Git or index validation refuses the proposed stage commit. */
  commitRefusal?: StageCommitRefusal;
};
/** A refused stage commit, handed back to the stage that wrote it. The
    controller does not judge what the hook printed: the stage reads it, repairs
    its files or reports why it cannot. `paths` are the files the refused commit
    held, for the message to name. */
export type StageCommitRefusal = { paths: string[] };
/** A spent commit retry may recover existing work, but cannot write another
    commit. The intent is flushed immediately before the hook can run. */
export type StageCommitControl = { recoveryHead?: string; beforeCommit: (head: string) => void | Promise<void> };
/** Repository hooks may take longer than ordinary Git probes. Expiry is
    retried by the controller while retaining the passed verdict and index. */
export const STAGE_COMMIT_TIMEOUT_MS = 15 * 60_000;
export type PipelineBaseResult = { ok: true; baseBranch: string; baseRef: string } | { ok: false; error: string };

/** Only a missing configured remote (Git exit 2) is local-only. A failed
    repository read must never silently remove a lane's publication fence. */
export async function resolveDeliveryRemote(repoDir: string, requested: string | undefined, exec: ExecPort,
  options: { allowLiteral?: boolean } = {}): Promise<
  { ok: true; remote: string; repository: string } | { ok: false; error: string; status: 400 | 409 }
> {
  const name = requested === undefined ? "origin" : requested;
  if (typeof name !== "string" || !name.trim() || name.startsWith("-") || /[\r\n\0]/.test(name)) {
    return { ok: false, error: "invalid delivery remote", status: 400 };
  }
  const alias = await exec("git", ["remote", "get-url", "--push", name], repoDir);
  const literal = options.allowLiteral && requested !== undefined
    && (/[/:\\]/.test(name) || fs.existsSync(path.resolve(repoDir, name)));
  if (alias.code === 2 && !literal) {
    return { ok: true, remote: "", repository: localRepositoryProjectId(repoDir)! };
  }
  if (alias.code !== 2 && (alias.code !== 0 || !alias.stdout.trim())) {
    return { ok: false, error: `could not read the repository's remotes: ${(alias.stderr || alias.stdout || "no output").trim()}; retry the request`, status: 409 };
  }
  // Creation also accepts stored literal targets from PR-refresh producers.
  // Adoption uses configured names only, so it cannot invent a new target.
  let remote = alias.code === 2 ? requested!.trim() : alias.stdout.trim();
  if (remote.startsWith("-") || /[\r\n\0]/.test(remote)) return { ok: false, error: "invalid delivery remote", status: 400 };
  // Preserve relative filesystem remotes in the sibling lane worktree.
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(remote) && !/^[^/]+:/.test(remote)) remote = path.resolve(repoDir, remote);
  const repository = projectIdentityFromRemote(remote, repoDir)?.project;
  if (!repository) return { ok: false, error: "invalid delivery remote", status: 400 };
  /* Publication uses the stored URL literally, including when a named remote
     expanded to it. Git can apply another existing rewrite to that URL. */
  const effective = await literalRemoteUrls(repoDir, remote, exec);
  if (!effective) return { ok: false, error: "could not read the repository's remotes; retry the request", status: 409 };
  const elsewhere = [...effective.fetch, ...effective.push].find((url) => projectIdentityFromRemote(url, repoDir)?.project !== repository);
  if (elsewhere !== undefined) {
    return { ok: false, status: 400, error: `this checkout's Git url insteadOf or pushInsteadOf settings rewrite the delivery remote ${remote} to another repository; remove the rewrite or deliver through a configured remote` };
  }
  return { ok: true, remote, repository };
}

/**
 * The fetch and push URLs Git itself uses for a literal remote `url` in the
 * checkout at `repoDir`, with its `insteadOf` and `pushInsteadOf` rewrites
 * applied; null when Git cannot answer. Read through a remote that exists
 * only on one command line, under a name no configured remote has, so
 * nothing is written. `names` are the configured remotes when the caller
 * already read them.
 */
export async function literalRemoteUrls(repoDir: string, url: string, exec: ExecPort, names?: readonly string[]): Promise<{ fetch: string[]; push: string[] } | null> {
  if (!url || url.startsWith("-") || /[\r\n\0]/.test(url)) return null;
  let taken = names;
  if (!taken) {
    const listed = await exec("git", ["remote"], repoDir, undefined, { timeoutMs: 10_000 });
    if (listed.code !== 0) return null;
    taken = listed.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  }
  let probe = "delegatus-literal-probe";
  for (let suffix = 1; taken.includes(probe); suffix++) probe = `delegatus-literal-probe-${suffix}`;
  const listed = await exec("git", ["-c", `remote.${probe}.url=${url}`, "remote", "-v"], repoDir, undefined, { timeoutMs: 10_000 });
  if (listed.code !== 0) return null;
  const urls = { fetch: [] as string[], push: [] as string[] };
  for (const line of listed.stdout.split("\n")) {
    const match = /^([^\t]+)\t(.*) \((fetch|push)\)$/.exec(line);
    if (match?.[1] === probe) urls[match[3] as "fetch" | "push"].push(match[2]!);
  }
  return urls.fetch.length && urls.push.length ? urls : null;
}

async function stageCommitRefusal(staged: readonly string[] | null, exec: ExecPort, cwd: string): Promise<StageCommitRefusal> {
  if (staged) return { paths: [...staged] };
  const index = await exec("git", ["diff", "--cached", "--name-only", "--no-renames", "-z", "HEAD", "--"], cwd);
  return { paths: index.code === 0 ? index.stdout.split("\0").filter(Boolean) : [] };
}

function failure(step: string, result: ExecResult): { ok: false; error: string } {
  return { ok: false, error: `${step}: ${(result.stderr || result.stdout || "no output").trim()}` };
}

/** Acceptance must inspect the immutable objects Git actually pushes.
    Replacement refs and legacy grafts otherwise change the local view. */
export function pipelineLiteralGitEnv(env?: Partial<NodeJS.ProcessEnv>): Partial<NodeJS.ProcessEnv> {
  const count = Number(env?.GIT_CONFIG_COUNT ?? process.env.GIT_CONFIG_COUNT ?? "0");
  return {
    ...env, GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: os.devNull,
    // Git emits graft deprecation advice even for this empty graft input.
    // A surviving push must not write that advice into its dead Viewer's pipe.
    // Append to inherited command configuration so unrelated hook settings survive.
    GIT_CONFIG_COUNT: String(count + 1),
    [`GIT_CONFIG_KEY_${count}`]: "advice.graftFileDeprecated",
    [`GIT_CONFIG_VALUE_${count}`]: "false",
  };
}

function withLiteralGitObjects(exec: ExecPort): ExecPort {
  return (command, args, cwd, env, options) => exec(command, args, cwd,
    pipelineLiteralGitEnv(env), options);
}

/** The cheap half of {@link resolvePipelineBase}: the branch-name shape, with
    no repository read and no network at all. Create runs this alone (#1799) so
    an invalid base branch is still refused before the record is admitted,
    while the fetch that used to run beside it happens in the controller. */
export function pipelineBaseBranchError(baseBranch: string | undefined): string | null {
  return validBaseBranch(baseBranch?.trim() || DEFAULT_PIPELINE_BASE_BRANCH) ? null : INVALID_BASE_BRANCH;
}

const INVALID_BASE_BRANCH = "the pipeline base branch is invalid";

/** The branch a pipeline resolves its base from when the caller named none. */
export const DEFAULT_PIPELINE_BASE_BRANCH = "main";
// Cached hardlinks may also belong to another checkout; keep package writes local.
const WORKTREE_INSTALL_BACKEND = "--backend=copyfile";

function validBaseBranch(value: string): boolean {
  return (
    /^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/.test(value) &&
    !value.includes("..") &&
    !value.includes("//") &&
    !value.includes("@{") &&
    !value.endsWith("/") &&
    !value.endsWith(".") &&
    !value.endsWith(".lock")
  );
}

function validPipelineBranch(value: string): boolean {
  return validBaseBranch(value);
}

/* A single-branch fetch of a repository that is already cloned. Since #1799
   no request and no lease holder waits on it: the create call is answered
   before the base is resolved, and the controller fetches outside the registry
   mutation. The bound is what stops an unanswered connection from leaving a
   lane in `provisioning` for ever. */
const BASE_FETCH_TIMEOUT = "60s";

/** The executor deadline ends the owned child on SIGKILL with no exit
    status. Retain the exit codes returned by older timeout adapters. */
function killedAtBound(result: ExecResult): boolean {
  return result.code === 124 || result.code === 137 || result.signal === "SIGKILL";
}

/** Resolves the exact commit a pipeline starts from. Without `baseRef` this
    is the one remote read an internal pipeline makes: a bounded fetch of
    `origin/<base>`, so the worktree starts from the current base (#360). A
    remote that cannot answer parks the lane rather than starting from a stale
    ref. A pinned `baseRef` never touches the network.

    Since #1799 the fetching form runs only in the controller, outside the
    registry lease; a request path that still calls this passes a pinned
    `baseRef`. */
export async function resolvePipelineBase(
  repoDir: string,
  input: { baseBranch?: string; baseRef?: string },
  exec: ExecPort,
): Promise<PipelineBaseResult> {
  const baseBranch = input.baseBranch?.trim() || DEFAULT_PIPELINE_BASE_BRANCH;
  if (!validBaseBranch(baseBranch)) return { ok: false, error: INVALID_BASE_BRANCH };
  const requestedRef = input.baseRef?.trim();
  if (!requestedRef) {
    const fetch = (await exec(
      "git",
      ["fetch", "--no-tags", "origin", `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`],
      repoDir, undefined, { timeoutMs: parseInt(BASE_FETCH_TIMEOUT) * 1_000 },
    ));
    if (killedAtBound(fetch)) return { ok: false, error: `fetching origin/${baseBranch}: git fetch timed out after ${BASE_FETCH_TIMEOUT}` };
    if (fetch.code !== 0) return failure(`fetching origin/${baseBranch}`, fetch);
  }
  const ref = requestedRef || `origin/${baseBranch}`;
  const resolved = (await exec("git", ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], repoDir));
  if (resolved.code !== 0) return failure(`resolving pipeline base ${ref}`, resolved);
  const baseRef = resolved.stdout.trim();
  if (!/^[0-9a-f]{40}$/i.test(baseRef)) return { ok: false, error: `resolving pipeline base ${ref}: expected an exact commit SHA` };
  return { ok: true, baseBranch, baseRef };
}

export async function provisionPipelineWorktree(pipeline: Pipeline, exec: ExecPort): Promise<PipelineGitResult> {
  if (!pipeline.baseBranch || !/^[0-9a-f]{40}$/i.test(pipeline.baseRef)) {
    return { ok: false, error: "the pipeline base is unresolved" };
  }
  const add = (await exec("git", ["worktree", "add", "-b", pipeline.branch, pipeline.worktreeDir, pipeline.baseRef], pipeline.repoDir));
  if (add.code !== 0) {
    const probe = (await exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], pipeline.worktreeDir));
    if (probe.code !== 0 || probe.stdout.trim() !== pipeline.branch) return failure("git worktree add", add);
  }
  const base = (await exec("git", ["rev-parse", "HEAD"], pipeline.worktreeDir));
  if (base.code !== 0 || !base.stdout.trim()) return failure("resolving the pipeline base ref", base);
  if (base.stdout.trim() !== pipeline.baseRef) return { ok: false, error: "the pipeline worktree does not match its persisted base" };
  recordWorktreeProvenance(pipeline.worktreeDir, { creator: "pipeline", id: pipeline.id });
  try { await prepareStageToolchain(pipeline, exec); }
  catch (error) { return { ok: false, error: dependencyEnvironmentError(error) }; }
  return { ok: true, sha: pipeline.baseRef, baseBranch: pipeline.baseBranch };
}

/** Git canonicalizes a worktree's parent path in its registration. */
function worktreePathMatches(registeredPath: string | undefined, lanePath: string): boolean {
  if (!registeredPath) return false;
  if (registeredPath === lanePath) return true;
  try { return fs.realpathSync(registeredPath) === fs.realpathSync(lanePath); }
  catch { return false; } // A missing path cannot prove this is the lane's checkout.
}

/** Provisioning uses the same bounded executor with a cancellation signal. */
export type ProvisionExecPort = (command: string, args: string[], cwd: string, signal?: AbortSignal, options?: { env?: Partial<NodeJS.ProcessEnv>; timeoutMs?: number; inheritFd?: number; additionalInheritedFds?: readonly number[] }) => Promise<ExecResult>;
export const realProvisionExec: ProvisionExecPort = async (command, args, cwd, signal, options) =>
  await realExec(command, args, cwd, options?.env, { signal, timeoutMs: options?.timeoutMs, inheritFd: options?.inheritFd, additionalInheritedFds: options?.additionalInheritedFds });

export async function resolvePipelineBaseAsync(
  repoDir: string,
  input: { baseBranch?: string; baseRef?: string },
  exec: ProvisionExecPort,
  signal?: AbortSignal,
): Promise<PipelineBaseResult> {
  const baseBranch = input.baseBranch?.trim() || DEFAULT_PIPELINE_BASE_BRANCH;
  if (!validBaseBranch(baseBranch)) return { ok: false, error: INVALID_BASE_BRANCH };
  const requestedRef = input.baseRef?.trim();
  let localBase = false;
  if (!requestedRef) {
    const origin = await exec("git", ["remote", "get-url", "origin"], repoDir, signal);
    if (signal?.aborted) return { ok: false, error: "pipeline provisioning cancelled" };
    localBase = origin.code === 2;
    if (!localBase && origin.code !== 0) return failure("reading origin for the pipeline base", origin);
  }
  if (!requestedRef && !localBase) {
    const fetch = await exec("git",
      ["fetch", "--no-tags", "origin", `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`], repoDir, signal,
      { timeoutMs: parseInt(BASE_FETCH_TIMEOUT) * 1_000 });
    if (signal?.aborted) return { ok: false, error: "pipeline provisioning cancelled" };
    if (killedAtBound(fetch)) return { ok: false, error: `fetching origin/${baseBranch}: git fetch timed out after ${BASE_FETCH_TIMEOUT}` };
    if (fetch.code !== 0) return failure(`fetching origin/${baseBranch}`, fetch);
  }
  if (signal?.aborted) return { ok: false, error: "pipeline provisioning cancelled" };
  const ref = requestedRef || (localBase ? `refs/heads/${baseBranch}` : `origin/${baseBranch}`);
  const resolved = await exec("git", ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], repoDir, signal);
  if (resolved.code !== 0) return failure(`resolving pipeline base ${ref}`, resolved);
  const baseRef = resolved.stdout.trim();
  if (!/^[0-9a-f]{40}$/i.test(baseRef)) return { ok: false, error: `resolving pipeline base ${ref}: expected an exact commit SHA` };
  return { ok: true, baseBranch, baseRef };
}

export async function provisionPipelineWorktreeAsync(pipeline: Pipeline, exec: ProvisionExecPort, signal?: AbortSignal, checkoutReady?: () => void,
  custody?: ProvisionCheckoutCustody): Promise<PipelineGitResult> {
  const selected = await planPipelineCheckout(pipeline, exec, signal);
  if (!selected.ok) return selected;
  let preservation: PreservedProvisionRef | undefined;
  const checked = await ensurePipelineCheckout(pipeline, selected.plan, exec, signal, custody, value => { preservation = value; });
  if (!checked.ok) return preservation ? { ...checked, preservedLocalRef: preservation } : checked;
  checkoutReady?.();
  const prepared = await prepareProvisionedPipeline(pipeline, checked.sha, exec, signal);
  return preservation ? { ...prepared, preservedLocalRef: preservation } : prepared;
}

export type PipelineCheckoutPlan = {
  branch: string;
  deliveryBranch: string;
  start: string;
  expectedHead: string;
  reuseBranch: boolean;
  backup?: PreservedProvisionRef;
  preserved?: PreservedProvisionRef;
};

export type ProvisionCheckoutCustody = {
  commonDir: string;
  addAdmitted: boolean;
  checkpointAlternative(plan: PipelineCheckoutPlan): Promise<void>;
  prepareInterruptedIndexRepair?(): Promise<void>;
  verify(): Promise<void>;
};

/** Select exact checkout inputs before writing a ref or creating a worktree. */
export async function planPipelineCheckout(pipeline: Pipeline, exec: ProvisionExecPort, signal?: AbortSignal): Promise<
  { ok: true; plan: PipelineCheckoutPlan } | { ok: false; error: string }
> {
  if (!pipeline.baseBranch || !/^[0-9a-f]{40}$/i.test(pipeline.baseRef)) return { ok: false, error: "the pipeline base is unresolved" };
  if (signal?.aborted) return { ok: false, error: "pipeline provisioning cancelled" };
  const legacy = await exec("git", ["show-ref", "--verify", "--quiet", `refs/heads/${pipeline.branch}`], pipeline.repoDir, signal);
  if (signal?.aborted) return { ok: false, error: "pipeline provisioning cancelled" };
  const deliveryBranch = pipeline.delivery?.disposition === "owner"
    ? pipeline.delivery.target.branch.replace(/^refs\/heads\//, "") : pipeline.branch;
  // Preserve older lane refs. A delivery ref held by another worktree uses a
  // lane ref too; publication still fences and writes the delivery target.
  let branch = legacy.code === 0 ? pipeline.branch : deliveryBranch;
  if (!validPipelineBranch(branch)) return { ok: false, error: "the pipeline branch is invalid" };
  const localRef = await exec("git", ["rev-parse", "--verify", `refs/heads/${branch}^{commit}`], pipeline.repoDir, signal);
  const localSha = localRef.code === 0 ? localRef.stdout.trim() : null;
  const owner = pipeline.delivery ? pipelineDeliveryLookup({ ...pipeline.delivery.target, active: true }) : null;
  const sameOwner = owner?.id === pipeline.id && owner.createdAt === pipeline.createdAt
    && owner.worktreeDir === pipeline.worktreeDir && owner.repoDir === pipeline.repoDir
    && owner.delivery?.target.remote === pipeline.delivery?.target.remote
    && deliveryOwnerError(pipeline, owner) === null;
  const operation = sameOwner ? owner?.delivery?.operation : undefined;
  const resumesPublication = !!operation && operation.epoch === pipeline.delivery?.epoch
    && operation.sha === localSha && (operation.state === "pending" || operation.state === "running");
  let ownsCheckout = false;
  if (deliveryBranch !== pipeline.branch) {
    const listing = await exec("git", ["worktree", "list", "--porcelain", "-z"], pipeline.repoDir, signal);
    if (listing.code !== 0) return failure("checking ownership of the existing pipeline branch", listing);
    const entries = listing.stdout.split("\0\0").map((record) => record.split("\0"));
    ownsCheckout = entries.some((fields) => fields.includes(`branch refs/heads/${branch}`)
      && worktreePathMatches(fields.find((field) => field.startsWith("worktree "))?.slice("worktree ".length), pipeline.worktreeDir));
    if (legacy.code === 0 && !ownsCheckout && !resumesPublication) {
      const holder = entries.find((fields) => fields.includes(`branch refs/heads/${pipeline.branch}`));
      const holdingPath = holder?.find((field) => field.startsWith("worktree "))?.slice("worktree ".length);
      const location = holdingPath ? `; it is held by worktree ${holdingPath}` : " and has no registered lane worktree";
      return { ok: false, error: `pipeline branch ${pipeline.branch} already exists${location}; preserve it and choose a new pipeline branch/worktree or resume its owning lane` };
    }
  }
  const resumesLocal = (ownsCheckout && sameOwner) || resumesPublication;
  const holdsInitialPin = pipeline.baseRefPinned && localSha === pipeline.baseRef;
  const backupPrefix = `refs/backup/provision-unpublished/${pipeline.branch}/`;
  let preserved: PreservedProvisionRef | undefined;
  let backup: PreservedProvisionRef | undefined;
  if (legacy.code === 0 && resumesLocal) {
    // A crash can leave a complete checkout before its outcome is persisted.
    // The ref itself carries the lane and count needed to replay its evidence.
    const backups = await exec("git", ["for-each-ref", "--format=%(refname) %(objectname)", backupPrefix], pipeline.repoDir, signal);
    if (backups.code !== 0) return failure("recovering provisioning backup evidence", backups);
    for (const record of backups.stdout.trim().split("\n")) {
      const [ref, sha] = record.split(" ");
      const match = ref?.startsWith(backupPrefix) ? ref.slice(backupPrefix.length).match(/^([1-9][0-9]*)-([0-9a-f]{40})$/) : null;
      if (match && sha === match[2] && Number.isSafeInteger(Number(match[1]))) {
        preserved = { ref, sha, unpublishedCommits: Number(match[1]) };
        break;
      }
    }
  }
  let remoteSha: string | null = null;
  if (deliveryBranch !== pipeline.branch && pipeline.delivery?.target.remote) {
    const remote = pipeline.delivery.target.remote;
    const ref = pipeline.delivery.target.branch;
    const probe = await exec("git", ["ls-remote", "--heads", remote, ref], pipeline.repoDir, signal);
    if (probe.code !== 0) return failure("checking the delivery branch before checkout", probe);
    remoteSha = probe.stdout.trim().split(/\s+/)[0] || null;
    if (remoteSha && !/^[0-9a-f]{40}$/i.test(remoteSha)) return { ok: false, error: "the delivery branch has no exact commit SHA" };
    if (remoteSha && remoteSha !== localSha) {
      const fetched = await exec("git", ["fetch", "--no-tags", remote, ref], pipeline.repoDir, signal);
      if (fetched.code !== 0) return failure("fetching the delivery branch before checkout", fetched);
      const present = await exec("git", ["cat-file", "-e", `${remoteSha}^{commit}`], pipeline.repoDir, signal);
      if (present.code !== 0) return { ok: false, error: "the delivery branch moved during fetch; retry provisioning at its current head" };
      if (localSha) {
        const localContainsRemote = await exec("git", ["merge-base", "--is-ancestor", remoteSha, localSha], pipeline.repoDir, signal);
        const remoteContainsLocal = await exec("git", ["merge-base", "--is-ancestor", localSha, remoteSha], pipeline.repoDir, signal);
        if (resumesLocal && !holdsInitialPin && localContainsRemote.code !== 0 && remoteContainsLocal.code !== 0) {
          return { ok: false, error: `delivery branch ${branch} has divergent local and remote commits; merge or choose the preserved tip before starting the lane` };
        }
      }
    }
  }
  if (signal?.aborted) return { ok: false, error: "pipeline provisioning cancelled" };
  const start = resumesLocal ? localSha ?? remoteSha ?? pipeline.baseRef
    : pipeline.baseRefPinned ? pipeline.baseRef : remoteSha ?? pipeline.baseRef;
  if (!resumesLocal && localSha && localSha !== start && deliveryBranch !== pipeline.branch) {
    const count = await exec("git", ["rev-list", "--count", `${remoteSha ?? pipeline.baseRef}..${localSha}`], pipeline.repoDir, signal);
    if (count.code !== 0) return failure("counting unpublished delivery commits", count);
    const unpublishedCommits = Number(count.stdout.trim());
    if (!Number.isSafeInteger(unpublishedCommits) || unpublishedCommits < 0) return { ok: false, error: "invalid unpublished delivery commit count" };
    if (unpublishedCommits > 0) {
      // Content-addressed and create-only: retries retain the same backup,
      // and no provisioning attempt can overwrite an earlier preserved tip.
      backup = { ref: `${backupPrefix}${unpublishedCommits}-${localSha}`, sha: localSha, unpublishedCommits };
    }
    // Keep the delivery ref and any holder untouched, even when it is free.
    branch = pipeline.branch;
  }
  const reuseLocal = localSha && (resumesLocal || localSha === start) && branch !== pipeline.branch;
  let expectedHead = start;
  if (resumesLocal && localSha && remoteSha && localSha !== remoteSha && !holdsInitialPin) {
    const remoteContainsLocal = await exec("git", ["merge-base", "--is-ancestor", localSha, remoteSha], pipeline.repoDir, signal);
    if (remoteContainsLocal.code === 0) expectedHead = remoteSha;
  }
  return { ok: true, plan: { branch, deliveryBranch, start, expectedHead,
    reuseBranch: Boolean(deliveryBranch === pipeline.branch ? localSha : legacy.code === 0 || reuseLocal),
    ...(backup ? { backup } : {}), ...(preserved ? { preserved } : {}) } };
}

export async function ensurePipelineCheckout(pipeline: Pipeline, plan: PipelineCheckoutPlan, exec: ProvisionExecPort,
  signal?: AbortSignal, custody?: ProvisionCheckoutCustody,
  preserve?: (value: PreservedProvisionRef) => void): Promise<PipelineGitResult> {
  const { deliveryBranch, start, expectedHead } = plan;
  let { branch } = plan;
  if (plan.preserved) preserve?.(plan.preserved);
  if (signal?.aborted) return { ok: false, error: "pipeline provisioning cancelled" };
  const inspected = custody && await inspectPlannedCheckout(pipeline, plan, custody, exec, signal);
  if (inspected && !inspected.ok) return inspected;
  if (inspected?.state === "absent" && plan.reuseBranch) {
    const branchHead = await exec("git", ["rev-parse", "--verify", `refs/heads/${branch}^{commit}`], pipeline.repoDir, signal);
    if (branchHead.code !== 0 || branchHead.stdout.trim() !== start) {
      return { ok: false, error: "the existing pipeline branch changed after checkout planning; inspect it before retrying" };
    }
  }
  if (plan.backup) {
    const { ref, sha } = plan.backup;
    const current = custody && await exec("git", ["rev-parse", "--verify", ref], pipeline.repoDir, signal);
    const backup = current && current.code === 0 && current.stdout.trim() === sha ? current
      : await exec("git", ["update-ref", ref, sha, "0".repeat(40)], pipeline.repoDir, signal);
    if (backup.code !== 0) {
      const existing = await exec("git", ["rev-parse", "--verify", ref], pipeline.repoDir, signal);
      if (existing.code !== 0 || existing.stdout.trim() !== sha) return failure("preserving unpublished delivery commits", backup);
    }
    preserve?.(plan.backup);
  }
  const addArgs = plan.reuseBranch
    ? ["worktree", "add", pipeline.worktreeDir, branch]
    : ["worktree", "add", "-b", branch, pipeline.worktreeDir, start];
  let add: ExecResult = inspected && inspected.state !== "absent" ? { code: 0, stdout: "", stderr: "" }
    : await exec("git", addArgs, pipeline.repoDir, signal);
  if (!signal?.aborted && add.code !== 0 && !add.signal && add.code !== null && !killedAtBound(add)) {
    const listing = await exec("git", ["worktree", "list", "--porcelain", "-z"], pipeline.repoDir, signal);
    if (listing.code !== 0) return failure("checking which worktree holds the pipeline branch", listing);
    const holder = listing.stdout.split("\0\0").map((record) => record.split("\0"))
      .find((fields) => fields.includes(`branch refs/heads/${branch}`)
        && !worktreePathMatches(fields.find((field) => field.startsWith("worktree "))?.slice("worktree ".length), pipeline.worktreeDir));
    if (holder) {
      const holdingPath = holder.find((field) => field.startsWith("worktree "))?.slice("worktree ".length);
      if (branch === pipeline.branch) {
        return { ok: false, error: `pipeline branch ${branch} is held by worktree ${holdingPath}; choose a new pipeline branch/worktree or resume its owning lane; the holding worktree was left untouched` };
      }
      branch = pipeline.branch;
      if (!validPipelineBranch(branch)) return { ok: false, error: "the pipeline branch is invalid" };
      await custody?.checkpointAlternative({ ...plan, branch, reuseBranch: false });
      add = await exec("git", ["worktree", "add", "-b", branch, pipeline.worktreeDir, start], pipeline.repoDir, signal);
      if (signal?.aborted) return { ok: false, error: "pipeline provisioning cancelled" };
      if (add.code !== 0) return { ok: false, error: `delivery branch ${deliveryBranch} is held by worktree ${holdingPath}; creating lane branch ${branch} failed; resolve the lane branch/path conflict and retry provisioning: ${(add.stderr || add.stdout).trim()}` };
    }
  }
  if (signal?.aborted) return { ok: false, error: "pipeline provisioning cancelled" };
  if (killedAtBound(add)) return { ok: false, error: "git worktree add: checkout interrupted or timed out after 60s" };
  if (add.signal || add.code === null) return failure("git worktree add interrupted", add);
  let finishedInterruptedCheckout = false;
  if (inspected && inspected.state === "initializing") {
    const finished = await finishInterruptedCheckout(pipeline, branch, start, exec, signal, custody);
    if (!finished.ok) return finished;
    finishedInterruptedCheckout = true;
  }
  if (add.code !== 0) {
    const probe = await exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], pipeline.worktreeDir, signal);
    if (probe.code !== 0 || probe.stdout.trim() !== branch) return failure("git worktree add", add);
    // Git writes the branch and HEAD before checkout finishes. A killed
    // checkout leaves its initialization lock, even when no files were written.
    const listing = await exec("git", ["worktree", "list", "--porcelain", "-z"], pipeline.worktreeDir, signal);
    if (listing.code !== 0) return failure("checking pipeline worktree initialization", listing);
    const entry = listing.stdout.split("\0\0").map((record) => record.split("\0"))
      .find((fields) => fields.includes(`branch refs/heads/${branch}`));
    if (!entry || entry.some((field) => field.startsWith("prunable"))) {
      return { ok: false, error: "the pipeline worktree has not finished initializing" };
    }
    if (entry.includes("locked initializing")) {
      const finished = await finishInterruptedCheckout(pipeline, branch, start, exec, signal, custody);
      if (!finished.ok) return finished;
      finishedInterruptedCheckout = true;
    }
    // Preserve existing files; a retry may adopt only a complete tracked tree.
    // Untracked files do not affect completeness and remain untouched.
    const tracked = await exec("git", ["diff", "--quiet", "HEAD", "--"], pipeline.worktreeDir, signal);
    if (tracked.code === 1) return { ok: false, error: "the pipeline worktree has incomplete or modified tracked files" };
    if (tracked.code !== 0) return failure("checking pipeline worktree tracked files", tracked);
  }
  if (signal?.aborted) return { ok: false, error: "pipeline provisioning cancelled" };
  if (expectedHead !== start && (inspected?.state !== "ready" || inspected.sha !== expectedHead)) {
    const merged = await exec("git", ["merge", "--ff-only", "--no-overwrite-ignore", expectedHead], pipeline.worktreeDir, signal);
    if (merged.code !== 0) return failure("fast-forwarding the delivery branch before production", merged);
  }
  const base = await exec("git", ["rev-parse", "HEAD"], pipeline.worktreeDir, signal);
  if (signal?.aborted) return { ok: false, error: "pipeline provisioning cancelled" };
  if (base.code !== 0 || !base.stdout.trim()) return failure("resolving the pipeline base ref", base);
  if (deliveryBranch === pipeline.branch && base.stdout.trim() !== pipeline.baseRef) {
    return { ok: false, error: "the pipeline worktree does not match its persisted base" };
  }
  if (base.stdout.trim() !== expectedHead) {
    return { ok: false, error: "the pipeline worktree does not match its selected start commit" };
  }
  if (finishedInterruptedCheckout) {
    const unlock = await exec("git", ["worktree", "unlock", pipeline.worktreeDir], pipeline.repoDir, signal);
    if (unlock.code !== 0) return failure("unlocking the finished pipeline checkout", unlock);
  }
  // The worktree sweep removes only checkouts with a record of who made them.
  // The pipeline's own record names this path too, so a failed write keeps it sweepable.
  await custody?.verify();
  recordWorktreeProvenance(pipeline.worktreeDir, { creator: "pipeline", id: pipeline.id });
  if (custody) {
    const receipt = await inspectPlannedCheckout(pipeline, { ...plan, branch }, { ...custody, addAdmitted: false }, exec, signal);
    if (!receipt.ok) return receipt;
    if (receipt.state !== "ready" || receipt.sha !== expectedHead) {
      return { ok: false, error: "the pipeline checkout could not be verified after creation" };
    }
  }
  return { ok: true, sha: base.stdout.trim(), baseBranch: pipeline.baseBranch };
}

async function inspectPlannedCheckout(pipeline: Pipeline, plan: PipelineCheckoutPlan, custody: ProvisionCheckoutCustody, exec: ProvisionExecPort,
  signal?: AbortSignal): Promise<
  { ok: true; state: "absent" | "initializing" } | { ok: true; state: "ready"; sha: string } | { ok: false; error: string }
> {
  const listing = await exec("git", ["worktree", "list", "--porcelain", "-z"], pipeline.repoDir, signal);
  if (listing.code !== 0) return failure("checking the pipeline checkout registration", listing);
  const entries = listing.stdout.split("\0\0").map(row => row.split("\0"));
  const registered = entries.find(fields => worktreePathMatches(
    fields.find(field => field.startsWith("worktree "))?.slice("worktree ".length), pipeline.worktreeDir));
  const present = fs.lstatSync(pipeline.worktreeDir, { throwIfNoEntry: false });
  if (!registered && !present) return { ok: true, state: "absent" };
  if (!registered || !present?.isDirectory() || registered.some(field => field.startsWith("prunable"))
    || !registered.includes(`branch refs/heads/${plan.branch}`)) {
    return { ok: false, error: "the checkout path or registration does not belong to the planned pipeline branch" };
  }
  const common = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], pipeline.worktreeDir, signal);
  if (common.code !== 0 || !worktreePathMatches(common.stdout.trim(), custody.commonDir)) {
    return { ok: false, error: "the pipeline checkout is registered to a different repository" };
  }
  const head = await exec("git", ["rev-parse", "HEAD"], pipeline.worktreeDir, signal);
  const sha = head.stdout.trim();
  if (head.code !== 0 || (sha !== plan.start && sha !== plan.expectedHead) || !registered.includes(`HEAD ${sha}`)) {
    return { ok: false, error: "the pipeline checkout does not match its persisted plan" };
  }
  const provenance = readWorktreeProvenance(pipeline.worktreeDir, { commonDir: custody.commonDir });
  if (provenance ? provenance.creator !== "pipeline" || provenance.id !== pipeline.id : !custody.addAdmitted) {
    return { ok: false, error: "the pipeline checkout has no matching creation evidence; preserve it and inspect its ownership before retrying" };
  }
  if (registered.includes("locked initializing")) return { ok: true, state: "initializing" };
  const staged = await exec("git", ["diff", "--cached", "--quiet", "HEAD", "--"], pipeline.worktreeDir, signal);
  if (staged.code === 1) return { ok: false, error: "the pipeline worktree index contains staged tracked changes" };
  if (staged.code !== 0) return failure("checking pipeline worktree staged tracked files", staged);
  const tracked = await exec("git", ["diff", "--quiet", "--"], pipeline.worktreeDir, signal);
  if (tracked.code === 1) return { ok: false, error: "the pipeline worktree has incomplete or modified tracked files" };
  if (tracked.code !== 0) return failure("checking pipeline worktree tracked files", tracked);
  return { ok: true, state: "ready", sha };
}

export async function verifyProvisioningCheckoutReceipt(pipeline: Pipeline, plan: PipelineCheckoutPlan, commonDir: string,
  exec: ProvisionExecPort, signal: AbortSignal): Promise<boolean> {
  const proof = await inspectPlannedCheckout(pipeline, plan, {
    commonDir, addAdmitted: false, checkpointAlternative: async () => {}, verify: async () => {},
  }, exec, signal);
  return proof.ok && proof.state === "ready" && proof.sha === plan.expectedHead;
}

export async function prepareProvisionedPipeline(pipeline: Pipeline, sha: string, exec: ProvisionExecPort, signal?: AbortSignal): Promise<PipelineGitResult> {
  try {
    await prepareStageToolchain(pipeline,
      (command, args, cwd, env, options) => exec(command, args, cwd, signal, { env, timeoutMs: options?.timeoutMs, inheritFd: options?.inheritFd, additionalInheritedFds: options?.additionalInheritedFds }), signal);
  }
  catch (error) {
    if (signal?.aborted) return { ok: false, error: "pipeline provisioning cancelled" };
    return { ok: false, error: dependencyEnvironmentError(error) };
  }
  if (signal?.aborted) return { ok: false, error: "pipeline provisioning cancelled" };
  return { ok: true, sha, baseBranch: pipeline.baseBranch };
}

/** What a retry says while a live Git process still initializes the worktree
    a previous attempt began. The controller retries it; nothing is touched. */
export const WORKTREE_INITIALIZATION_HELD = "the pipeline worktree is still being initialized by git process";

/** A live Git process working on this checkout: the add that created it
    names it in its argv, its checkout child carries it as GIT_WORK_TREE, and
    anything else runs inside it. Only Git writes a checkout's index. */
function liveGitOwner(worktreeDir: string): number | null {
  const inside = (candidate: string | null) => candidate === worktreeDir || Boolean(candidate?.startsWith(`${worktreeDir}${path.sep}`));
  for (const candidate of procBackend.listProcesses()) {
    if (!/^git(?:-|$)/.test(path.basename(candidate.argv[0] ?? ""))) continue;
    if (candidate.argv.includes(worktreeDir) || inside(candidate.cwd)
      || procBackend.readEnvVar(candidate.pid, "GIT_WORK_TREE") === worktreeDir) return candidate.pid;
  }
  return null;
}

/**
 * Finishes the checkout a killed `git worktree add` began (#2176).
 *
 * `git worktree add` locks the new entry `initializing`, writes the branch and
 * HEAD, runs `git reset --hard` to populate it, and unlocks. A child killed at
 * its bound stops between the second and the last step: the lock stays, the
 * index lock its checkout held stays, and every later attempt used to refuse
 * the entry for ever. With no Git process left on the checkout, doing the two
 * remaining steps is exactly what Git itself would have done. It runs only
 * while the checkout sits at the commit the add was creating, so no stage can
 * have run in it. It rebuilds the index and checks out only missing files;
 * checkout-index never overwrites a file that appeared after the safety scan.
 */
async function finishInterruptedCheckout(pipeline: Pipeline, branch: string, start: string, exec: ProvisionExecPort, signal?: AbortSignal,
  custody?: ProvisionCheckoutCustody): Promise<PipelineGitResult> {
  const owner = liveGitOwner(pipeline.worktreeDir);
  if (owner !== null) return { ok: false, error: `${WORKTREE_INITIALIZATION_HELD} ${owner}` };

  // A worktree path can be occupied by another clone that happens to have
  // the same branch and commit. Prove both the registration and repository
  // identity from the lane's owning repository before touching its lock/index.
  const listing = await exec("git", ["worktree", "list", "--porcelain", "-z"], pipeline.repoDir, signal);
  if (listing.code !== 0) return failure("checking the interrupted pipeline worktree registration", listing);
  const entry = listing.stdout.split("\0\0").map((record) => record.split("\0"))
    .find((fields) => fields.includes(`worktree ${pipeline.worktreeDir}`));
  if (!entry || !entry.includes(`branch refs/heads/${branch}`) || !entry.includes("locked initializing")) {
    return { ok: false, error: "the interrupted pipeline checkout is not registered to this lane; preserve it and inspect the repository before retrying" };
  }
  const registeredPath = entry.find((field) => field.startsWith("worktree "))?.slice("worktree ".length);
  try {
    if (!registeredPath || fs.realpathSync(registeredPath) !== fs.realpathSync(pipeline.worktreeDir)) {
      return { ok: false, error: "the interrupted pipeline checkout path does not match this lane; preserve it and inspect the repository before retrying" };
    }
  } catch {
    return { ok: false, error: "the interrupted pipeline checkout path does not match this lane; preserve it and inspect the repository before retrying" };
  }
  const commonDir = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], pipeline.worktreeDir, signal);
  const repoCommonDir = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], pipeline.repoDir, signal);
  if (commonDir.code !== 0 || repoCommonDir.code !== 0 || !commonDir.stdout.trim() || !repoCommonDir.stdout.trim()) {
    return failure("verifying the interrupted pipeline checkout repository", commonDir.code !== 0 ? commonDir : repoCommonDir);
  }
  try {
    if (fs.realpathSync(commonDir.stdout.trim()) !== fs.realpathSync(repoCommonDir.stdout.trim())) {
      return { ok: false, error: "the interrupted pipeline checkout belongs to a different repository; preserve it and retry after restoring this lane's worktree path" };
    }
  } catch {
    return { ok: false, error: "the interrupted pipeline checkout repository could not be verified; preserve it and inspect the worktree before retrying" };
  }

  const head = await exec("git", ["rev-parse", "HEAD"], pipeline.worktreeDir, signal);
  if (head.code !== 0) return failure("reading the interrupted pipeline checkout", head);
  if (head.stdout.trim() !== start) {
    return { ok: false, error: `the interrupted pipeline checkout is at ${shortId(head.stdout.trim())}, not its start commit ${shortId(start)}; remove the worktree and retry-stage` };
  }
  // A checkout killed while Git is building its index can leave an empty
  // index, so use the selected start tree as the source of tracked paths.
  const tree = await exec("git", ["ls-tree", "-r", "--full-tree", "-z", "HEAD"], pipeline.worktreeDir, signal);
  if (tree.code !== 0) return failure("checking tracked paths in the interrupted pipeline checkout", tree);
  const trackedEntries = tree.stdout.split("\0").filter(Boolean).map((entry) => {
    const separator = entry.indexOf("\t");
    const [mode = "", type = "", sha = ""] = entry.slice(0, separator).split(" ");
    const file = separator < 0 ? "" : entry.slice(separator + 1);
    return { mode, type, sha, file };
  });
  const collisions: string[] = [];
  const missingTrackedPaths: string[] = [];
  for (const trackedEntry of trackedEntries) {
    if (signal?.aborted) return { ok: false, error: "pipeline provisioning cancelled" };
    if (trackedEntry.type === "commit") continue; // --no-recurse-submodules leaves submodule contents alone.
    const parts = trackedEntry.file.split("/");
    let candidate = pipeline.worktreeDir;
    let fileInfo: fs.Stats | null = null;
    let blocked = false;
    for (let index = 0; index < parts.length; index += 1) {
      candidate = path.join(candidate, parts[index]!);
      try { fileInfo = fs.lstatSync(candidate); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") { fileInfo = null; break; }
        if ((error as NodeJS.ErrnoException).code === "ENOTDIR") { blocked = true; break; }
        return { ok: false, error: `checking interrupted checkout path ${trackedEntry.file}: ${error instanceof Error ? error.message : "filesystem read failed"}` };
      }
      if (index < parts.length - 1 && (!fileInfo.isDirectory() || fileInfo.isSymbolicLink())) { blocked = true; break; }
      if (index === parts.length - 1 && fileInfo.isDirectory()) {
        const hasContent = (directory: string): boolean => fs.readdirSync(directory, { withFileTypes: true }).some((child) => {
          if (child.isDirectory() && !child.isSymbolicLink()) return hasContent(path.join(directory, child.name));
          return true;
        });
        try { blocked = hasContent(candidate); }
        catch (error) { return { ok: false, error: `checking interrupted checkout path ${trackedEntry.file}: ${error instanceof Error ? error.message : "filesystem read failed"}` }; }
      }
    }
    if (blocked) { collisions.push(trackedEntry.file); continue; }
    if (!fileInfo) {
      missingTrackedPaths.push(trackedEntry.file);
      continue; // A missing file is ordinary interrupted checkout state.
    }
    const isExpectedSymlink = trackedEntry.mode === "120000";
    if (fileInfo.isSymbolicLink() !== isExpectedSymlink) {
      return { ok: false, error: `the interrupted pipeline checkout contains a modified tracked path (${trackedEntry.file}); preserve it, move it aside, then retry-stage` };
    }
    if (trackedEntry.mode !== "120000" && trackedEntry.mode !== "160000") {
      const expectedExecutable = trackedEntry.mode === "100755";
      if (Boolean(fileInfo.mode & 0o111) !== expectedExecutable) {
        return { ok: false, error: `the interrupted pipeline checkout contains a modified tracked path (${trackedEntry.file}); preserve it, move it aside, then retry-stage` };
      }
    }
    let actualSha: string;
    if (isExpectedSymlink) {
      // A symlink blob stores the link text. Reading or hashing its path would
      // follow the target and may run content filters, so hash readlink bytes
      // using Git's blob object framing directly.
      let link: Buffer;
      try { link = fs.readlinkSync(candidate, { encoding: "buffer" }); }
      catch (error) { return { ok: false, error: `checking interrupted tracked path ${trackedEntry.file}: ${error instanceof Error ? error.message : "symlink read failed"}` }; }
      actualSha = crypto.createHash("sha1").update(`blob ${link.byteLength}\0`).update(link).digest("hex");
    } else {
      const actual = await exec("git", ["hash-object", `--path=${trackedEntry.file}`, "--", trackedEntry.file], pipeline.worktreeDir, signal);
      if (actual.code !== 0) return failure(`checking interrupted tracked path ${trackedEntry.file}`, actual);
      actualSha = actual.stdout.trim();
    }
    if (actualSha !== trackedEntry.sha) {
      return { ok: false, error: `the interrupted pipeline checkout contains a modified tracked path (${trackedEntry.file}); preserve it, move it aside, then retry-stage` };
    }
  }
  if (collisions.length > 0) {
    return { ok: false, error: `the interrupted pipeline checkout has untracked content blocking tracked paths (${collisions.slice(0, 3).join(", ")}); preserve it, move it aside, then retry-stage` };
  }
  const stagedAtStart = await exec("git", ["diff", "--cached", "--quiet", "--diff-filter=ACMRT", "HEAD", "--"], pipeline.worktreeDir, signal);
  if (stagedAtStart.code === 1) return { ok: false, error: "the interrupted pipeline checkout contains staged tracked changes; preserve them, move them aside, then retry-stage" };
  if (stagedAtStart.code !== 0) return failure("checking staged changes in the interrupted pipeline checkout", stagedAtStart);
  const stillOwned = liveGitOwner(pipeline.worktreeDir);
  if (stillOwned !== null) return { ok: false, error: `${WORKTREE_INITIALIZATION_HELD} ${stillOwned}` };
  const gitDir = await exec("git", ["rev-parse", "--path-format=absolute", "--git-dir"], pipeline.worktreeDir, signal);
  if (gitDir.code !== 0 || !gitDir.stdout.trim()) return failure("locating the interrupted pipeline checkout", gitDir);
  const indexLock = path.join(gitDir.stdout.trim(), "index.lock");
  let originalLock: string | null;
  try {
    const stat = fs.lstatSync(indexLock, { bigint: true });
    originalLock = `${stat.dev}:${stat.ino}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { ok: false, error: `checking interrupted checkout index custody: ${error instanceof Error ? error.message : "filesystem read failed"}` };
    originalLock = null;
  }
  if (!custody?.prepareInterruptedIndexRepair) return { ok: false, error: "interrupted checkout repair requires controller-owned admission; retry through provisioning" };
  // The lock removal is itself a destructive effect. Recheck the live Git
  // owner and acquire the lane's native add fence after the keyed admission,
  // so a close or takeover that wins first cannot unlink another writer's lock.
  const ownerBeforeAdmission = liveGitOwner(pipeline.worktreeDir);
  if (ownerBeforeAdmission !== null) return { ok: false, error: `${WORKTREE_INITIALIZATION_HELD} ${ownerBeforeAdmission}` };
  await custody.prepareInterruptedIndexRepair();
  if (signal?.aborted) return { ok: false, error: "pipeline provisioning cancelled" };
  const ownerAfterAdmission = liveGitOwner(pipeline.worktreeDir);
  if (ownerAfterAdmission !== null) return { ok: false, error: `${WORKTREE_INITIALIZATION_HELD} ${ownerAfterAdmission}` };
  const stagedAfterAdmission = await exec("git", ["diff", "--cached", "--quiet", "--diff-filter=ACMRT", "HEAD", "--"], pipeline.worktreeDir, signal);
  if (stagedAfterAdmission.code === 1) return { ok: false, error: "the interrupted pipeline checkout acquired staged changes during repair admission; preserve them and retry-stage" };
  if (stagedAfterAdmission.code !== 0) return failure("rechecking staged interrupted checkout paths", stagedAfterAdmission);
  const ownerAfterStagedCheck = liveGitOwner(pipeline.worktreeDir);
  if (ownerAfterStagedCheck !== null) return { ok: false, error: `${WORKTREE_INITIALIZATION_HELD} ${ownerAfterStagedCheck}` };
  let currentLock: string | null;
  try {
    const stat = fs.lstatSync(indexLock, { bigint: true });
    currentLock = `${stat.dev}:${stat.ino}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { ok: false, error: `checking interrupted checkout index custody: ${error instanceof Error ? error.message : "filesystem read failed"}` };
    currentLock = null;
  }
  if (currentLock !== originalLock) return { ok: false, error: "the interrupted pipeline checkout index lock changed during repair admission; preserve it and retry-stage" };
  if (currentLock !== null) fs.unlinkSync(indexLock);
  const index = await exec("git", ["read-tree", "HEAD"], pipeline.worktreeDir, signal);
  if (index.code !== 0) return failure("rebuilding the interrupted pipeline checkout index", index);
  // Checkout only files proven missing. If one appears after the scan, Git
  // refuses to overwrite it; every already-present path stays untouched.
  if (missingTrackedPaths.length > 0) {
    const checkout = await exec("git", ["checkout-index", "--", ...missingTrackedPaths], pipeline.worktreeDir, signal);
    if (checkout.code !== 0) return failure("finishing the interrupted pipeline checkout", checkout);
  }
  const tracked = await exec("git", ["diff", "--quiet", "HEAD", "--"], pipeline.worktreeDir, signal);
  if (tracked.code === 1) return { ok: false, error: "the interrupted pipeline checkout changed during repair; preserve it and retry-stage" };
  if (tracked.code !== 0) return failure("verifying the interrupted pipeline checkout repair", tracked);
  const staged = await exec("git", ["diff", "--cached", "--quiet", "HEAD", "--"], pipeline.worktreeDir, signal);
  if (staged.code === 1) return { ok: false, error: "the interrupted pipeline checkout index changed during repair; preserve it and retry-stage" };
  if (staged.code !== 0) return failure("verifying the interrupted pipeline checkout index", staged);
  return { ok: true, sha: start };
}

async function changedWorktreePaths(
  exec: ExecPort,
  cwd: string,
): Promise<{ ok: true; paths: string[] } | { ok: false; error: string }> {
  const tracked = (await exec("git", ["diff", "--name-only", "--no-renames", "-z", "HEAD", "--", ".", ...CONTROLLER_ARTIFACT_PATHSPECS], cwd));
  if (tracked.code !== 0) return failure("checking tracked stage output paths", tracked);
  const untracked = (await exec("git", ["ls-files", "--others", "--exclude-standard", "-z", "--", ".", ...CONTROLLER_ARTIFACT_PATHSPECS], cwd));
  if (untracked.code !== 0) return failure("checking untracked stage output paths", untracked);
  const paths = `${tracked.stdout}\0${untracked.stdout}`.split("\0").filter(Boolean);
  return { ok: true, paths: [...new Set(paths)] };
}

type StageCommitReceipt = { version: 1; id: string; parent: string; tree: string; paths: string[] };

type RawTreeChange = { path: string; before: string; after: string };

function rawTreeChanges(output: string): RawTreeChange[] {
  const fields = output.split("\0");
  const changes: RawTreeChange[] = [];
  for (let index = 0; index < fields.length; index += 2) {
    const header = fields[index].trim();
    if (!header && index === fields.length - 1) break;
    const match = /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]{40}) ([0-9a-f]{40}) [AMDT]$/.exec(header);
    const file = fields[index + 1];
    if (!match || !file || file.includes("\uFFFD")) throw new Error("unverifiable index paths");
    changes.push({ path: file, before: `${match[1]} ${match[3]}`, after: `${match[2]} ${match[4]}` });
  }
  return changes;
}

/** An old merge snapshot can be restored into both index and worktree after
    newer main was accepted. Revalidate against main's retired file versions
    at every settlement, using the lane's fixed base rather than a later pass.
    Ambiguous reversions stay intact and return to the stage's repair path. */
async function staleStageIndex(pipeline: Pipeline, head: string, tree: string, exec: ExecPort): Promise<PipelineGitResult | null> {
  exec = withLiteralGitObjects(exec);
  const cwd = pipeline.worktreeDir;
  const diff = ["--raw", "--no-abbrev", "--no-renames", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", "-z"];
  const staged = await exec("git", ["diff", ...diff, head, tree, "--", ".", ...CONTROLLER_ARTIFACT_PATHSPECS], cwd);
  if (staged.code !== 0) return failure("revalidating stage index custody", staged);
  try {
    const changes = rawTreeChanges(staged.stdout);
    if (!changes.length) return null;
    const baseBranch = pipeline.baseBranch?.trim() || DEFAULT_PIPELINE_BASE_BRANCH;
    if (!validBaseBranch(baseBranch)) return { ok: false, error: "stage index custody requires a valid base branch" };
    const main = await exec("git", ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${baseBranch}^{commit}`], cwd);
    if (main.code === 1) return null; // No remote main integration to revalidate.
    if (main.code !== 0) return failure("reading main for stage index custody", main);
    const integrated = await exec("git", ["merge-base", head, main.stdout.trim()], cwd);
    if (integrated.code !== 0) return failure("locating integrated main for stage index custody", integrated);
    const boundary = await exec("git", ["merge-base", pipeline.baseRef, integrated.stdout.trim()], cwd);
    if (boundary.code !== 0) return failure("locating the stage index custody boundary", boundary);
    if (boundary.stdout.trim() === integrated.stdout.trim()) return null;
    const files = changes.map((change) => change.path);
    const current = await exec("git", ["--literal-pathspecs", "ls-tree", "-r", "-z", integrated.stdout.trim(), "--", ...files], cwd);
    if (current.code !== 0) return failure("reading integrated main file versions", current);
    const versions = new Map<string, string>();
    for (const entry of current.stdout.split("\0").filter(Boolean)) {
      const separator = entry.indexOf("\t");
      const match = /^([0-7]{6}) (?:blob|commit) ([0-9a-f]{40})$/.exec(entry.slice(0, separator));
      if (separator < 0 || !match) throw new Error("unverifiable main tree");
      versions.set(entry.slice(separator + 1), `${match[1]} ${match[2]}`);
    }
    const history = await exec("git", ["--literal-pathspecs", "log", "--format=", "--first-parent", "--diff-merges=first-parent", ...diff,
      `${boundary.stdout.trim()}..${integrated.stdout.trim()}`, "--", ...files], cwd);
    if (history.code !== 0) return failure("reading retired main file versions", history);
    const retired = new Map<string, Set<string>>();
    for (const change of rawTreeChanges(history.stdout)) {
      const values = retired.get(change.path) ?? new Set<string>();
      values.add(change.before); retired.set(change.path, values);
    }
    const absent = `000000 ${"0".repeat(40)}`;
    const stale = changes.filter((change) => change.after !== (versions.get(change.path) ?? absent)
      && retired.get(change.path)?.has(change.after)).map((change) => change.path);
    return stale.length ? { ok: false,
      error: "stale stage index restores earlier integrated main content; preserve the files and replay the intended patch before retrying",
      commitRefusal: { paths: stale } } : null;
  } catch {
    return { ok: false, error: "stage index custody could not be verified; preserve the index and worktree" };
  }
}

function readStageCommitReceipt(receiptFile: string, parent: string, declaredOutputs: readonly string[]): StageCommitReceipt | null {
  try {
    if (fs.statSync(receiptFile).size > 128 * 1024) throw new Error("oversized receipt");
    const value: unknown = JSON.parse(fs.readFileSync(receiptFile, "utf8"));
    if (!value || typeof value !== "object") throw new Error("invalid receipt");
    const receipt = value as StageCommitReceipt;
    if (receipt.version !== 1 || !/^[0-9a-f-]{36}$/.test(receipt.id)
      || receipt.parent !== parent || !/^[0-9a-f]{40}$/.test(receipt.tree)
      || !Array.isArray(receipt.paths) || receipt.paths.length === 0
      || !receipt.paths.every((file) => typeof file === "string" && pathIsDeclaredOutput(file, declaredOutputs))) {
      throw new Error("invalid receipt");
    }
    return receipt;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** The controller flushes ownership before Git writes. Recovery must prove the
    exact parent, tree, nonce and declared paths; a familiar commit title alone
    never grants a read-only stage permission to have created a commit. */
async function recoverStageCommit(
  receiptFile: string,
  parent: string,
  head: string,
  declaredOutputs: readonly string[],
  exec: ExecPort,
  cwd: string,
): Promise<PipelineGitResult | null> {
  let receipt: StageCommitReceipt | null;
  try {
    receipt = readStageCommitReceipt(receiptFile, parent, declaredOutputs);
    if (!receipt) return null;
  } catch {
    return { ok: false, error: "the stage commit ownership receipt could not be verified; preserve the checkout and receipt" };
  }
  const proof = await exec("git", ["show", "-s", "--format=%P%x00%T%x00%B", head], cwd);
  if (proof.code !== 0) return failure("verifying the owned stage commit", proof);
  const [parents, tree, body] = proof.stdout.split("\0");
  if (parents !== receipt.parent || tree !== receipt.tree
    || !body?.split("\n").includes(`Delegatus-Stage-Commit: ${receipt.id}`)) return null;
  const committed = await exec("git", ["diff", "--name-only", "--no-renames", "-z", parent, head, "--"], cwd);
  if (committed.code !== 0) return failure("verifying owned stage output paths", committed);
  const paths = committed.stdout.split("\0").filter(Boolean);
  if (paths.length !== new Set(receipt.paths).size
    || paths.some((file) => !receipt.paths.includes(file) || !pathIsDeclaredOutput(file, declaredOutputs))) return null;
  const remaining = await changedWorktreePaths(exec, cwd);
  if (!remaining.ok) return remaining;
  if (remaining.paths.length) return { ok: false, error: "the owned stage commit has newer worktree changes; preserve them before recovery" };
  const unstage = await unstageControllerArtifacts(exec, cwd);
  if (unstage) return unstage;
  return { ok: true, sha: head };
}

/** Delegatus worktrees use the completed per-input cache. Other repositories
    retain private hook tools and preserve installations their writers own. */
async function prepareStageToolchain(pipeline: Pipeline, exec: ExecPort, signal?: AbortSignal): Promise<void> {
  if (path.resolve(pipeline.repoDir) === path.resolve(pipeline.worktreeDir)) return;
  if (await prepareLockedDependencies(pipeline.worktreeDir, { exec, signal })) return;
  isolateWorktreeDependencies(pipeline);
  const local = path.join(pipeline.worktreeDir, "node_modules");
  try { fs.lstatSync(local); return; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  // A non-package repository needs no preparation. If the source has tools,
  // an absent lane manifest must still refuse sharing and try a private install.
  if (!fs.existsSync(path.join(pipeline.worktreeDir, "package.json"))
    && !fs.existsSync(path.join(pipeline.repoDir, "node_modules"))) return;
  // Repositories tracking dependencies must not acquire an ignored install.
  const ignored = await exec("git", ["check-ignore", "--quiet", "node_modules/"], pipeline.worktreeDir);
  if (ignored.code === 1) return;
  if (ignored.code !== 0) throw new Error("checking ignored repository hook dependencies failed");
  signal?.throwIfAborted();
  const prepared = await prepareWorktreeDependencies(pipeline, { signal });
  if (prepared !== "private-install") return;
  signal?.throwIfAborted();
  const installed = await exec("bun", ["install", "--frozen-lockfile", "--ignore-scripts", WORKTREE_INSTALL_BACKEND], pipeline.worktreeDir,
    pipelinePublicationHookEnv(), { signal, timeoutMs: 180_000 });
  signal?.throwIfAborted();
  if (installed.code !== 0) throw new Error("private repository hook dependency installation failed");
}

function dependencyEnvironmentError(error: unknown): string {
  return error instanceof Error && error.message.startsWith("stage environment:") ? error.message
    : "stage environment: preparing isolated worktree dependencies failed; source dependencies preserved";
}

/** Git owns its short-lived index lock and hook protocol. Verify the actual
    commit against the validated parent and tree before accepting it. A raced
    commit is rolled back by CAS, retaining the index and worktree for repair. */
async function commitStageTree(pipeline: Pipeline, parent: string, tree: string, messages: string[], exec: ExecPort,
  identity: RepositoryCommitIdentity, outputPaths?: readonly string[], beforeCommit?: () => void | Promise<void>): Promise<PipelineGitResult> {
  const cwd = pipeline.worktreeDir;
  const changed = (): PipelineGitResult => ({ ok: false, deferred: true, error: "stage index custody changed during validation; retrying with fresh evidence" });
  const branch = await exec("git", ["symbolic-ref", "HEAD"], cwd);
  if (branch.code !== 0 || !branch.stdout.trim().startsWith("refs/heads/")) return failure("pinning the stage commit branch", branch);
  const locations = await exec("git", ["rev-parse", "--path-format=absolute", "--git-path", "index"], cwd);
  if (locations.code !== 0 || !path.isAbsolute(locations.stdout.trim())) return failure("locating stage index custody", locations);
  // An observed foreign claim is never ours to remove or to spend a retry on.
  if (fs.existsSync(`${locations.stdout.trim()}.lock`)) return { ok: false, deferred: true,
    error: "stage index custody is held by another Git writer; retrying later" };
  if (outputPaths) {
    const changedPaths = await exec("git", ["diff", "--name-only", "--no-renames", "-z", parent, tree, "--"], cwd);
    if (changedPaths.code !== 0) return failure("verifying the stage commit output tree", changedPaths);
    const paths = changedPaths.stdout.split("\0").filter(Boolean);
    if (paths.length !== outputPaths.length || paths.some((file) => !outputPaths.includes(file))) {
      return { ok: false, error: "the stage commit tree differs from its declared output paths; preserve the index and worktree" };
    }
  }
  const markerKey = identity.policy === "repository" && !identity.coauthor ? "Stage-Settlement" : "Delegatus-Stage-Settlement";
  const marker = `${markerKey}: ${crypto.randomUUID()}`;
  await beforeCommit?.();
  const commit = await exec("git", ["commit", ...[...messages, marker, ...(identity.coauthor ? [identity.coauthor] : [])].flatMap(message => ["-m", message])], cwd,
    pipelineLiteralGitEnv({ ...identity.env, ...cpuPriorityEnv(instanceCpuPrioritySource(pipeline.taskIds)) }), { timeoutMs: STAGE_COMMIT_TIMEOUT_MS });
  if (commit.code !== 0) {
    const current = await exec("git", ["rev-parse", "HEAD"], cwd);
    if (current.code === 0 && current.stdout.trim() !== parent) return changed();
    if (commit.code === null && /^command timed out after \d+ms(?:$|:)/.test(commit.stderr)) {
      return { ...failure("committing the passed stage", commit), deferred: true, commitTimeout: true };
    }
    if (commit.code === null && commit.stderr.trim() === "command cancelled" && !commit.stdout.trim()) {
      return { ...failure("committing the passed stage", commit), deferred: true, commitCancelled: true };
    }
    return failure("committing the passed stage", commit);
  }
  const head = await exec("git", ["rev-parse", "HEAD"], cwd);
  if (head.code !== 0) return failure("recording the stage commit", head);
  const sha = head.stdout.trim();
  const proof = await exec("git", ["show", "-s", "--format=%P%x00%T%x00%B", sha], cwd, pipelineLiteralGitEnv());
  if (proof.code !== 0) return failure("verifying the stage commit", proof);
  const [parents, committedTree, body] = proof.stdout.split("\0");
  const ownsCommit = body?.split("\n").includes(marker);
  const currentBranch = await exec("git", ["symbolic-ref", "HEAD"], cwd);
  if (currentBranch.code !== 0) return failure("verifying the stage commit branch", currentBranch);
  if (parents === parent && committedTree === tree && ownsCommit && currentBranch.stdout.trim() === branch.stdout.trim()) return { ok: true, sha };
  // A post-commit writer may already have advanced HEAD. Only undo the commit
  // we can attribute to this call, and never overwrite a later ref update.
  if (/^[0-9a-f]{40}$/.test(parents) && ownsCommit) {
    const rollback = await exec("git", ["update-ref", "-m", "defer unvalidated stage commit", currentBranch.stdout.trim(), parents, sha], cwd);
    if (rollback.code !== 0) return failure("restoring the raced stage commit parent", rollback);
  }
  return changed();
}

/** The controller's own stage commit, made directly on `parent`. A restart uses
 * this to tell the commit it had started from one somebody else added. The
 * settlement marker is the proof `commitStageTree` relies on too: a repository
 * hook may rewrite the subject. */
export async function isStageSettlementCommit(pipeline: Pipeline, parent: string, sha: string, exec: ExecPort): Promise<boolean> {
  const proof = await exec("git", ["show", "-s", "--format=%P%x00%B", sha], pipeline.worktreeDir, pipelineLiteralGitEnv());
  const [parents, body] = proof.stdout.split("\0");
  return proof.code === 0 && parents === parent && !!body && /^(?:Delegatus-)?Stage-Settlement: [0-9a-f-]{36}$/m.test(body);
}

export async function commitPipelineStage(
  pipeline: Pipeline,
  stageId: string,
  allowCommit: boolean,
  exec: ExecPort,
  declaredOutputs: readonly string[] = [],
  protectedHead: string | null = allowCommit ? null : pipeline.lastPassedCommit,
  receiptFile?: string,
  control?: StageCommitControl,
): Promise<PipelineGitResult> {
  // A Viewer exit can leave a source-owned link behind. Reap it before
  // inspecting paths or recovering an already-landed commit.
  try { isolateWorktreeDependencies(pipeline); }
  catch (error) {
    return { ok: false, error: `committing the passed stage: releasing interrupted repository hook toolchain: ${error instanceof Error ? error.message : "unknown failure"}` };
  }
  const status = (await exec("git", ["status", "--porcelain", "--", ".", ...CONTROLLER_ARTIFACT_PATHSPECS], pipeline.worktreeDir));
  if (status.code !== 0) return failure("checking the pipeline worktree", status);
  const initialHead = (await exec("git", ["rev-parse", "HEAD"], pipeline.worktreeDir));
  if (initialHead.code !== 0 || !initialHead.stdout.trim()) return failure("recording the passed stage commit", initialHead);
  const sha = initialHead.stdout.trim();
  const unrecoveredRetry: PipelineGitResult = { ok: false, error: "the stage's one commit retry was already started and no completed commit could be recovered; preserve the worktree for the operator" };
  if (control?.recoveryHead === sha) return unrecoveredRetry;
  if (protectedHead !== null && initialHead.stdout.trim() !== protectedHead) {
    if (!allowCommit && receiptFile && declaredOutputs.length) {
      const recovered = await recoverStageCommit(receiptFile, protectedHead, initialHead.stdout.trim(), declaredOutputs, exec, pipeline.worktreeDir);
      if (recovered) return recovered;
    }
    return { ok: false, error: `read-only stage ${stageId} created a commit` };
  }
  const settleWithoutCommit = async (): Promise<PipelineGitResult> => {
    const unstage = await unstageControllerArtifacts(exec, pipeline.worktreeDir);
    return unstage ?? { ok: true, sha };
  };
  const stagingFailure = (result: ExecResult): PipelineGitResult => ({
    ok: false,
    error: `${failure("staging the passed stage", result).error}\nWorktree changes:\n${status.stdout.trimEnd()}`,
  });
  let changedOutputPaths: string[] = [];
  if (!allowCommit) {
    if (declaredOutputs.length === 0) {
      if (!status.stdout.trim()) return settleWithoutCommit();
      return { ok: false, error: `read-only stage ${stageId} modified the pipeline worktree` };
    }
    const changed = (await changedWorktreePaths(exec, pipeline.worktreeDir));
    if (!changed.ok) return { ok: false, error: `staging the passed stage: ${changed.error}` };
    const refused = changed.paths.filter((candidate) => !pathIsDeclaredOutput(candidate, declaredOutputs));
    if (refused.length > 0) {
      return { ok: false, error: `read-only stage ${stageId} modified undeclared worktree paths` };
    }
    if (changed.paths.length === 0) return settleWithoutCommit();
    changedOutputPaths = changed.paths;
  } else if (!status.stdout.trim()) {
    return settleWithoutCommit();
  }
  if (control?.recoveryHead !== undefined) return unrecoveredRetry;
  // Staging can overwrite an index version that exists nowhere in the worktree.
  const identity = await repositoryCommitIdentity(pipeline.worktreeDir, exec, undefined, "lane", pipelineCommitDestination(pipeline));
  if (identity.refusal) return { ok: false, error: identity.refusal };
  if (allowCommit) {
    // With exclusion pathspecs, `add -A .` can reject an ignored directory
    // even when it contains tracked files. Update the index's tracked paths
    // first, then add only eligible untracked files using literal pathspecs.
    // Git 2.56 rejects add -u on an empty index. The second porcelain column
    // tells us whether any tracked worktree change needs staging.
    if (/^.[MTADRCU]/m.test(status.stdout)) {
      const tracked = await exec("git", ["add", "-u", "--", ".", ...CONTROLLER_ARTIFACT_PATHSPECS], pipeline.worktreeDir);
      if (tracked.code !== 0) return stagingFailure(tracked);
    }
    const untracked = await exec("git", ["ls-files", "--others", "--exclude-standard", "-z", "--", ".", ...CONTROLLER_ARTIFACT_PATHSPECS], pipeline.worktreeDir);
    if (untracked.code !== 0) return stagingFailure(untracked);
    const paths = untracked.stdout.split("\0").filter(Boolean);
    for (let start = 0; start < paths.length; start += 100) {
      const add = await exec("git", ["add", "--", ...paths.slice(start, start + 100).map(file => `:(top,literal)${file}`)], pipeline.worktreeDir);
      if (add.code !== 0) return stagingFailure(add);
    }
  } else {
    // Git 2.56 rejects new files passed to add -u and paths already
    // removed from the index. Stage only outputs still needing an update.
    const pending = await exec("git", ["ls-files", "--modified", "--others", "--exclude-standard", "-z", "--", ...declaredOutputs], pipeline.worktreeDir);
    if (pending.code !== 0) return stagingFailure(pending);
    const pendingPaths = new Set(pending.stdout.split("\0"));
    const outputs = changedOutputPaths.filter(file => pendingPaths.has(file));
    for (let start = 0; start < outputs.length; start += 100) {
      const add = await exec("git", ["add", "--", ...outputs.slice(start, start + 100).map(file => `:(top,literal)${file}`)], pipeline.worktreeDir);
      if (add.code !== 0) return stagingFailure(add);
    }
  }
  if (!allowCommit) {
    const staged = (await exec(
      "git",
      ["diff", "--cached", "--name-only", "--no-renames", "-z", "HEAD", "--", ...declaredOutputs],
      pipeline.worktreeDir,
    ));
    if (staged.code !== 0) return stagingFailure(staged);
    const stagedPaths = new Set(staged.stdout.split("\0").filter(Boolean));
    const missing = changedOutputPaths.find((candidate) => !stagedPaths.has(candidate));
    if (missing) return stagingFailure({ code: 1, stdout: "", stderr: `declared output ${missing} was not staged` });
  }
  const unstage = await unstageControllerArtifacts(exec, pipeline.worktreeDir);
  if (unstage) return unstage;
  const tree = await exec("git", ["write-tree"], pipeline.worktreeDir);
  if (tree.code !== 0 || !/^[0-9a-f]{40}$/i.test(tree.stdout.trim())) return failure("pinning stage index custody", tree);
  const custodyTree = tree.stdout.trim();
  if (/^[0-9a-f]{40}$/i.test(pipeline.baseRef)) {
    const stale = await staleStageIndex(pipeline, sha, custodyTree, exec);
    if (stale) return stale;
  }
  let receipt: StageCommitReceipt | undefined;
  if (!allowCommit && receiptFile && protectedHead && /^[0-9a-f]{40}$/.test(protectedHead)) {
    try {
      const previous = readStageCommitReceipt(receiptFile, protectedHead, declaredOutputs);
      if (previous?.tree === custodyTree && previous.paths.length === changedOutputPaths.length
        && new Set(previous.paths).size === changedOutputPaths.length
        && previous.paths.every(file => changedOutputPaths.includes(file))) receipt = previous;
      else {
        receipt = { version: 1, id: crypto.randomUUID(), parent: protectedHead, tree: custodyTree, paths: changedOutputPaths };
        writeJsonDurably(receiptFile, receipt);
      }
    } catch {
      return { ok: false, error: "the stage commit ownership receipt could not be verified; preserve the checkout and receipt" };
    }
  }
  const head = await exec("git", ["rev-parse", "HEAD"], pipeline.worktreeDir);
  const recheckedTree = await exec("git", ["write-tree"], pipeline.worktreeDir);
  if (head.code !== 0 || recheckedTree.code !== 0) return failure("rechecking stage index custody", head.code !== 0 ? head : recheckedTree);
  if (head.stdout.trim() !== sha || recheckedTree.stdout.trim() !== custodyTree) {
    return { ok: false, deferred: true, error: "stage index custody changed during validation; retrying with fresh evidence" };
  }
  try { await prepareStageToolchain(pipeline, exec); }
  catch (error) {
    return { ok: false, error: `committing the passed stage: preparing repository hook toolchain: ${error instanceof Error ? error.message : "unknown failure"}` };
  }
  const commit = await commitStageTree(pipeline, sha, custodyTree, [`pipeline(${pipeline.id}): complete ${stageId}`,
      ...(receipt ? [`Delegatus-Stage-Commit: ${receipt.id}`] : [])], exec, identity, allowCommit ? undefined : changedOutputPaths,
      () => control?.beforeCommit(sha));
  if (!commit.ok) {
    if (commit.deferred) return commit;
    return { ...commit,
      commitRefusal: await stageCommitRefusal(allowCommit ? null : changedOutputPaths, exec, pipeline.worktreeDir) };
  }
  if (receipt && receiptFile) {
    return await recoverStageCommit(receiptFile, receipt.parent, commit.sha, declaredOutputs, exec, pipeline.worktreeDir)
      ?? { ok: false, error: "the stage commit differs from its durable ownership receipt; preserve the checkout and receipt" };
  }
  if (!allowCommit) {
    const committed = (await exec(
      "git",
      ["diff", "--name-only", "--no-renames", "-z", initialHead.stdout.trim(), commit.sha, "--", ...declaredOutputs],
      pipeline.worktreeDir,
    ));
    if (committed.code !== 0) return failure("verifying committed declared output paths", committed);
    const committedPaths = new Set(committed.stdout.split("\0").filter(Boolean));
    const missing = changedOutputPaths.find((candidate) => !committedPaths.has(candidate));
    if (missing) return { ok: false, error: `declared output ${missing} was not committed` };
  }
  return { ok: true, sha: commit.sha };
}

async function unstageControllerArtifacts(exec: ExecPort, worktreeDir: string): Promise<PipelineGitResult | null> {
  try {
    await protectExistingControllerArtifacts(worktreeDir, exec);
  } catch (error) {
    return { ok: false, error: `protecting controller pipeline artifacts: ${error instanceof Error ? error.message : "unknown error"}` };
  }
  const result = await exec(
    "git",
    ["reset", "--quiet", "HEAD", "--", ...CONTROLLER_ARTIFACT_GIT_PATHS],
    worktreeDir,
  );
  return result.code === 0 ? null : failure("unstaging controller pipeline artifacts", result);
}

export type PipelineWorktreeChanges =
  | { ok: true; paths: string[]; truncated: boolean }
  | { ok: false; error: string };

/** Lists the uncommitted paths a pipeline worktree still holds. Closing a
    pipeline (#670) must never discard stage work, so the close only reads this
    — it reports what it left behind instead of resetting or cleaning. */
export async function pipelineWorktreeChanges(
  pipeline: Pick<Pipeline, "worktreeDir">,
  exec: ExecPort,
  limit = 20,
): Promise<PipelineWorktreeChanges> {
  const status = (await exec("git", ["status", "--porcelain", "--", ".", ...CONTROLLER_ARTIFACT_PATHSPECS], pipeline.worktreeDir));
  if (status.code !== 0) return failure("checking the pipeline worktree", status);
  const paths = status.stdout
    .split("\n")
    .map((line) => line.trimEnd())
    /* Porcelain v1 lines are `XY <path>`; a rename carries `<old> -> <new>`. */
    .filter((line) => line.length > 3)
    .map((line) => line.slice(3).split(" -> ").at(-1)!.trim())
    .filter((entry) => entry.length > 0);
  return { ok: true, paths: paths.slice(0, limit), truncated: paths.length > limit };
}

const WORKTREE_STAMP_PATHS = 5_000;

/** Identifies the head and every uncommitted file as they are now, so a later
    reading can tell whether anything moved. A file's size and write time stand
    for its content. Null when the checkout cannot be read, or holds more
    changes than one reading may walk. */
export async function pipelineWorktreeStamp(pipeline: Pick<Pipeline, "worktreeDir">, exec: ExecPort): Promise<string | null> {
  const head = await exec("git", ["rev-parse", "HEAD"], pipeline.worktreeDir);
  if (head.code !== 0) return null;
  const status = await exec("git", ["status", "--porcelain", "-z", "--untracked-files=all", "--", ".", ...CONTROLLER_ARTIFACT_PATHSPECS],
    pipeline.worktreeDir, { GIT_OPTIONAL_LOCKS: "0" });
  if (status.code !== 0) return null;
  const names: string[] = [];
  const fields = status.stdout.split("\0").filter(Boolean);
  for (let index = 0; index < fields.length; index += 1) {
    names.push(fields[index]!.slice(3));
    // `-z` puts a rename's or copy's old path in its own field.
    if (/^(?:[RC]|.[RC])/.test(fields[index]!)) index += 1;
  }
  if (names.length > WORKTREE_STAMP_PATHS) return null;
  const files: string[] = [];
  for (const name of names) {
    const stat = await fs.promises.lstat(path.join(pipeline.worktreeDir, name), { bigint: true }).catch(() => null);
    files.push(stat ? `${stat.size}:${stat.mtimeNs}` : "-");
  }
  return crypto.createHash("sha256").update(JSON.stringify([head.stdout.trim(), status.stdout, files])).digest("hex");
}

/** Controlled attributes prove containment independently of repository merge
    drivers. Shadow all merge attributes in a private bare repository that can
    read the lane's objects but writes only its own temporary proof objects. */
async function compareStageTrees(pipeline: Pick<Pipeline, "worktreeDir">, head: string, accepted: string, exec: ExecPort,
  options: { parents?: string[]; resolvedTree?: string; resolvedCommit?: string; candidate?: string } = {}): Promise<ExecResult & { resolutionPaths?: string[]; resolutionPreserved?: boolean }> {
  const objects = (await exec("git", ["rev-parse", "--git-path", "objects"], pipeline.worktreeDir));
  if (objects.code !== 0) return objects;
  let proof: string | undefined;
  try {
    proof = await fs.promises.mkdtemp(path.join(os.tmpdir(), "llv-stage-tree-proof-"));
    await fs.promises.mkdir(path.join(proof, "objects", "info"), { recursive: true });
    await fs.promises.mkdir(path.join(proof, "refs"));
    await fs.promises.mkdir(path.join(proof, "info"));
    await fs.promises.writeFile(path.join(proof, "HEAD"), "ref: refs/heads/proof\n");
    const format = head.length === 64 ? "\trepositoryformatversion = 1\n[extensions]\n\tobjectformat = sha256\n" : "";
    await fs.promises.writeFile(path.join(proof, "config"), `[core]\n\tbare = true\n${format}`);
    await fs.promises.writeFile(path.join(proof, "objects", "info", "alternates"), `${JSON.stringify(path.resolve(pipeline.worktreeDir, objects.stdout.trim()))}\n`);
    await fs.promises.writeFile(path.join(proof, "info", "attributes"), "* merge=text\n");
    const env = {
      GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0", GIT_ATTR_NOSYSTEM: "1",
      GIT_CONFIG_PARAMETERS: undefined,
      GIT_COMMON_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined,
      GIT_OBJECT_DIRECTORY: undefined, GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
    };
    const compare = async (left: string, right: string) => (await exec("git", [`--git-dir=${proof}`, "merge-tree", "--write-tree", "--name-only", "-z", "--no-messages",
      left, right], pipeline.worktreeDir, env));
    let left = head, right = accepted;
    let result = (await compare(left, right));
    const conflicts = new Set<string>();
    const collectConflicts = () => {
      if (result.code === 1) result.stdout.split("\0").slice(1).filter(Boolean).forEach((file) => conflicts.add(file));
    };
    collectConflicts();
    for (const parent of options.parents ?? []) {
      if (result.code !== 0 && result.code !== 1) return result;
      // Intermediate commits and trees remain entirely inside the proof repo.
      const checkpoint = (await exec("git", [`--git-dir=${proof}`, "commit-tree", result.stdout.split("\0")[0].trim(),
        "-p", left, "-p", right, "-m", "accepted merge proof"], pipeline.worktreeDir, { ...env, ...controllerCommitIdentityEnv() }));
      if (checkpoint.code !== 0) return checkpoint;
      left = checkpoint.stdout.trim();
      right = parent;
      result = (await compare(left, right));
      collectConflicts();
    }
    if (options.resolvedTree && (result.code === 0 || result.code === 1)) {
      const changed = (await exec("git", [`--git-dir=${proof}`, "diff-tree", "--no-commit-id", "--name-only", "-r", "-z",
        "--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=none", result.stdout.split("\0")[0].trim(), options.resolvedTree], pipeline.worktreeDir, env));
      if (changed.code !== 0) return changed;
      const resolutionPaths = [...new Set([...conflicts, ...changed.stdout.split("\0").filter(Boolean)])];
      let resolutionPreserved = false;
      if (resolutionPaths.length && options.candidate && options.resolvedCommit) {
        const automaticTree = result.stdout.split("\0")[0].trim();
        const diff = ["diff", "--quiet", "--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=none"];
        let comparable = true;
        for (const file of conflicts) {
          const delta = (await exec("git", [`--git-dir=${proof}`, "--literal-pathspecs", ...diff,
            automaticTree, options.resolvedCommit, "--", file], pipeline.worktreeDir, env));
          if (delta.code !== 0 && delta.code !== 1) return delta;
          // A binary/conflict choice can equal Git's provisional tree. It
          // needs exact evidence, since that tree encodes no resolution delta.
          if (delta.code === 0) {
            const exact = (await exec("git", [`--git-dir=${proof}`, "--literal-pathspecs", ...diff,
              options.candidate, options.resolvedCommit, "--", file], pipeline.worktreeDir, env));
            if (exact.code !== 0 && exact.code !== 1) return exact;
            if (exact.code === 1) { comparable = false; break; }
          }
        }
        if (comparable) {
          const base = (await exec("git", [`--git-dir=${proof}`, "commit-tree", automaticTree, "-p", left, "-p", right,
            "-m", "accepted resolution baseline"], pipeline.worktreeDir, { ...env, ...controllerCommitIdentityEnv() }));
          if (base.code !== 0) return base;
          const candidateTree = (await exec("git", [`--git-dir=${proof}`, "rev-parse", `${options.candidate}^{tree}`], pipeline.worktreeDir, env));
          if (candidateTree.code !== 0) return candidateTree;
          const resolvedTree = (await exec("git", [`--git-dir=${proof}`, "rev-parse", `${options.resolvedCommit}^{tree}`], pipeline.worktreeDir, env));
          if (resolvedTree.code !== 0) return resolvedTree;
          // Graft both trees onto the private baseline. This also works with
          // Git 2.39, whose merge-tree has no explicit merge-base option.
          const candidateProof = (await exec("git", [`--git-dir=${proof}`, "commit-tree", candidateTree.stdout.trim(), "-p", base.stdout.trim(),
            "-m", "candidate resolution proof"], pipeline.worktreeDir, { ...env, ...controllerCommitIdentityEnv() }));
          if (candidateProof.code !== 0) return candidateProof;
          const resolvedProof = (await exec("git", [`--git-dir=${proof}`, "commit-tree", resolvedTree.stdout.trim(), "-p", base.stdout.trim(),
            "-m", "accepted resolution proof"], pipeline.worktreeDir, { ...env, ...controllerCommitIdentityEnv() }));
          if (resolvedProof.code !== 0) return resolvedProof;
          const contained = (await compare(candidateProof.stdout.trim(), resolvedProof.stdout.trim()));
          if (contained.code !== 0 && contained.code !== 1) return contained;
          resolutionPreserved = contained.code === 0 && contained.stdout.split("\0")[0].trim() === candidateTree.stdout.trim();
        }
      }
      return { ...result, code: conflicts.size ? 1 : result.code, resolutionPaths, resolutionPreserved };
    }
    return result;
  } catch (error) {
    return { code: 128, stdout: "", stderr: `isolating the accepted content comparison: ${String(error)}` };
  } finally {
    if (proof) await fs.promises.rm(proof, { recursive: true, force: true });
  }
}

/** The lane's final content is present when merging it into the base tip
 * succeeds and leaves the base tip's tree unchanged. */
export async function pipelineTreeContainsWork(repoDir: string, tip: string, laneHead: string, exec: ExecPort): Promise<boolean> {
  const literalExec = withLiteralGitObjects(exec);
  const result = await compareStageTrees({ worktreeDir: repoDir }, tip, laneHead, literalExec);
  if (result.code === 1) return false;
  if (result.code !== 0) throw new Error("local Git tree comparison unavailable");
  const tree = await literalExec("git", ["rev-parse", `${tip}^{tree}`], repoDir);
  if (tree.code !== 0) throw new Error("local Git base tree unavailable");
  return result.stdout.split("\0")[0].trim() === tree.stdout.trim();
}

/** Transfer a pass only across clean main integrations. Ancestry alone also
    admits new lane work. Reconstruct every non-main merge with controlled
    attributes, so an amended merge or a custom driver cannot hide that work. */
export async function verifyPassedHeadIntegration(pipeline: Pipeline, passed: string, accepted: string, exec: ExecPort,
  verifiedMainSha?: string): Promise<
  { ok: true; passedSha: string; acceptedSha: string; mainSha: string } | { ok: false; error: string }
> {
  const literalExec = withLiteralGitObjects(exec);
  const refuse = (reason: string) => ({ ok: false as const, error: `${reason}; a fresh review is required before accepting this head` });
  const ancestor = await literalExec("git", ["merge-base", "--is-ancestor", passed, accepted], pipeline.worktreeDir);
  if (ancestor.code !== 0) return refuse(ancestor.code === 1
    ? "the previously passed commit is not an ancestor of acceptedSha"
    : "could not verify the previously passed commit is an ancestor of acceptedSha");
  const baseBranch = pipeline.baseBranch || DEFAULT_PIPELINE_BASE_BRANCH;
  if (!validBaseBranch(baseBranch)) return refuse("could not verify the configured main branch");
  // Settlement supplies the freshly fetched remote tip, never a tracking ref
  // an agent can move locally. Explicit operator adoption retains its old read.
  const main = verifiedMainSha === undefined
    ? await literalExec("git", ["rev-parse", "--verify", `refs/remotes/origin/${baseBranch}^{commit}`], pipeline.worktreeDir)
    : { code: 0, stdout: verifiedMainSha };
  const mainSha = main.stdout.trim();
  if (main.code !== 0 || !/^[0-9a-f]{40}$/i.test(mainSha)) return refuse(`could not verify origin/${baseBranch}`);
  const introduced = await literalExec("git", ["rev-list", "--parents", accepted, `^${passed}`, `^${mainSha}`], pipeline.worktreeDir);
  if (introduced.code !== 0) return refuse("could not enumerate changes after the passed head");
  for (const line of introduced.stdout.trim().split("\n").filter(Boolean)) {
    const [commit, firstParent, mainParent, ...extra] = line.split(" ");
    if (extra.length || ![commit, firstParent, mainParent].every((sha) => typeof sha === "string" && /^[0-9a-f]{40}$/i.test(sha))) {
      return refuse("acceptedSha contains additional lane work beyond clean main merges");
    }
    const fromMain = await literalExec("git", ["merge-base", "--is-ancestor", mainParent, mainSha], pipeline.worktreeDir);
    if (fromMain.code !== 0) return refuse("acceptedSha contains a merge from outside the configured main branch");
    const automatic = await compareStageTrees(pipeline, firstParent, mainParent, literalExec);
    if (automatic.code !== 0) return refuse("acceptedSha contains a merge that cannot be proven clean");
    const tree = await literalExec("git", ["rev-parse", `${commit}^{tree}`], pipeline.worktreeDir);
    if (tree.code !== 0 || tree.stdout.trim() !== automatic.stdout.split("\0")[0].trim()) {
      return refuse("acceptedSha contains additional content or resolutions in a main merge");
    }
  }
  return { ok: true, passedSha: passed, acceptedSha: accepted, mainSha };
}

/** `git cherry` strips whitespace before comparing patch IDs. Keep its fast
    history scan, then require the changed file paths, modes, hunk section and
    exact added / removed lines and context to agree before treating a
    whitespace-insensitive match as retained. Line positions are omitted so a
    replay still matches after surrounding lines move on a newer base. */
interface ExactCommitPatch {
  signature: string;
  paths: string[];
  locations: Array<{ path: string; start: number }>;
}

async function exactCommitPatch(pipeline: Pipeline, commit: string, exec: ExecPort): Promise<ExactCommitPatch | null | { error: string }> {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "llv-pipeline-patch-"));
  const patchPath = path.join(scratch, "patch.diff");
  try {
    // Keep arbitrarily large binary patches off the executor's bounded stdout
    // buffer. The comparison needs the full patch, so read Git's file output
    // only after Git has completed successfully.
    const patch = (await exec("git", ["diff-tree", "--root", "--no-commit-id", "--no-ext-diff", "--no-textconv", "--no-renames",
      "--ignore-submodules=none", "--binary", "--full-index", "--unified=3", `--output=${patchPath}`, commit], pipeline.worktreeDir));
    if (patch.code !== 0) return { error: failure("reading accepted replay patch", patch).error };
    const names = (await exec("git", ["diff-tree", "--root", "--no-commit-id", "--no-renames", "--name-only", "-r", "-z", commit], pipeline.worktreeDir));
    if (names.code !== 0) return { error: failure("reading accepted replay paths", names).error };
    const paths = names.stdout.split("\0").filter(Boolean);
    const evidence: string[] = [];
    const locations: ExactCommitPatch["locations"] = [];
    let fileIndex = -1;
    let binary = false;
    let inHunk = false;
    for (const line of fs.readFileSync(patchPath, "utf8").split("\n")) {
      if (line.startsWith("diff --git ")) {
        fileIndex++;
        evidence.push(line);
        binary = false;
        inHunk = false;
      } else if (binary) {
        evidence.push(line);
      } else if (/^(?:old mode|new mode|new file mode|deleted file mode|GIT binary patch|literal |delta )/.test(line)) {
        evidence.push(line);
        binary = line === "GIT binary patch";
      } else if (line.startsWith("@@")) {
        // Keep Git's function/section label (the text after the closing @@) to
        // distinguish different areas of a file; retain old-side coordinates separately.
        const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
        if (!hunk || !paths[fileIndex]) return { error: "reading accepted replay hunk location: malformed Git patch" };
        locations.push({ path: paths[fileIndex], start: Number(hunk[1]) });
        evidence.push(`@@${hunk[5]}`);
        inHunk = true;
      } else if (inHunk && ((line.startsWith("+") || line.startsWith("-") || line.startsWith(" "))
        || line.startsWith("\\ No newline"))) {
        evidence.push(line);
      }
    }
    return evidence.length ? { signature: evidence.join("\n"), paths, locations } : null;
  } catch (error) {
    return { error: `reading accepted replay patch: ${String(error)}` };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** Map a replay hunk's parent-side line to the accepted commit's parent.
    Changes before the hunk shift its coordinate; a change overlapping the
    hunk start makes the location unprovable and must fail closed. */
export async function mapReplayPatchLocation(
  pipeline: Pipeline,
  acceptedCommit: string,
  replayCommit: string,
  location: ExactCommitPatch["locations"][number],
  exec: ExecPort,
): Promise<number | null | { error: string }> {
  const acceptedParent = (await exec("git", ["rev-parse", `${acceptedCommit}^`], pipeline.worktreeDir));
  if (acceptedParent.code !== 0) return { error: failure("reading accepted patch parent", acceptedParent).error };
  const replayParent = (await exec("git", ["rev-parse", `${replayCommit}^`], pipeline.worktreeDir));
  if (replayParent.code !== 0) return { error: failure("reading replay patch parent", replayParent).error };
  const diff = (await exec("git", ["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--unified=0",
    acceptedParent.stdout.trim(), replayParent.stdout.trim(), "--", location.path], pipeline.worktreeDir));
  if (diff.code !== 0) return { error: failure("mapping replay hunk location", diff).error };
  let delta = 0;
  for (const line of diff.stdout.split("\n")) {
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!hunk) continue;
    const oldCount = Number(hunk[2] ?? 1);
    const newStart = Number(hunk[3]);
    const newCount = Number(hunk[4] ?? 1);
    if (newCount > 0 && location.start >= newStart && location.start < newStart + newCount) return null;
    if (location.start >= newStart + newCount) delta += oldCount - newCount;
    else if (location.start >= newStart) return null;
  }
  return location.start + delta;
}

/** The trusted publication detectors apply to names and messages alike. */
function* publicationTextScan(text: string): Generator<void, string | null> {
  const decoded = canonicalSensitiveText(text, true);
  if (decoded.error) return null;
  const view = decoded.text.normalize("NFKC");
  const normalized = view.toLocaleLowerCase("en-US");
  const findings = staticSensitiveClasses(view);
  if (findings.has("credential") || findings.has("home_path")) return null;
  const compact = compactSensitiveText(normalized);
  for (const fingerprint of publicationFingerprints.fingerprints) {
    const text = "exactOnly" in fingerprint && fingerprint.exactOnly ? normalized : compact;
    for (let offset = 0; offset + fingerprint.length <= text.length; offset++) {
      if (offset % 256 === 0) yield;
      if (crypto.createHash("sha256").update(text.slice(offset, offset + fingerprint.length)).digest("hex") === fingerprint.sha256) return null;
    }
  }
  return normalized;
}

function publicationTextSafe(text: string): string | null {
  const scan = publicationTextScan(text);
  for (;;) { const next = scan.next(); if (next.done) return next.value; }
}

/** The controller yields between bounded fingerprint slices while checking
 * a stage summary; synchronous commit validation keeps the same scanner. */
export async function pipelinePublicationTextSafe(text: string): Promise<string | null> {
  const scan = publicationTextScan(text);
  for (;;) {
    const next = scan.next();
    if (next.done) return next.value;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}

function admittedMailbox(local: string, domain: string, machinePolicy: boolean): boolean {
  return local === "noreply" || local === "no-reply" || domain === "users.noreply.github.com"
    || (machinePolicy && local === "support" && domain === "github.com");
}

/** Compare the complete literal mailbox and check for addresses embedded in
 * the display name. Forge-authored merge commits have a distinct committer. */
function admittedCommitMailbox(name: string, email: string, field: "author" | "committer", parentCount: number, machinePolicy: boolean): boolean {
  if (!name.trim() || /[\x00-\x1f\x7f]/.test(name)) return false;
  const mailbox = mailboxPattern(true).exec(email);
  if (!mailbox || mailbox.index !== 0 || mailbox[0].length !== email.length) return false;
  const local = mailbox[1].toLowerCase(), domain = mailbox[2].toLowerCase();
  if ((!machinePolicy && local.startsWith('"')) || !admittedMailbox(local, domain, machinePolicy)) return false;
  if (local === "noreply" && domain === "github.com" && (!machinePolicy || field === "committer")
    && (field !== "committer" || parentCount < 2)) return false;
  const decodedName = canonicalSensitiveText(name, true);
  if (decodedName.error) return false;
  for (const mailbox of decodedName.text.normalize("NFKC").toLowerCase().matchAll(mailboxPattern(true))) {
    if (!admittedMailbox(mailbox[1], mailbox[2], machinePolicy)) return false;
  }
  return true;
}

/** Restored messages are publication surfaces too. Scan the whole decoded
    message; only role mailboxes in the final attribution trailer block earn
    an exemption. Unknown attribution is refused without copying its value. */
function admittedPublicationMessage(message: string): boolean {
  const normalized = publicationTextSafe(message);
  if (normalized === null) return false;
  const lines = normalized.trimEnd().split("\n");
  let trailerStart = lines.length;
  while (trailerStart > 0 && /^[a-z0-9][a-z0-9-]*[ \t]*:[ \t]*\S/.test(lines[trailerStart - 1])) trailerStart--;
  if (trailerStart === 0 || lines[trailerStart - 1].trim() !== "") trailerStart = lines.length;
  for (let line = 0; line < lines.length; line++) {
    for (const mailbox of lines[line].matchAll(mailboxPattern(true))) {
      const role = mailbox[1] === "noreply" || mailbox[1] === "no-reply"
        || (mailbox[1] === "support" && mailbox[2] === "github.com");
      if (!role || line < trailerStart || !/^(?:co-authored-by|signed-off-by)[ \t]*:/.test(lines[line])) return false;
    }
  }
  return true;
}

/** Retained patch history admits subsequent builder edits just as ordinary
    ancestry does. Merge commits have no cherry patch-id; unique merge content
    therefore needs the controlled tree proof. Record the builder's unchanged
    tree with both parents only when restored identities are admitted. A clean
    recommit must never regain a rejected identity through its second parent.
    Then CAS the ref; delivery still owns publication. */
export async function reconcilePipelineStageHead(pipeline: Pipeline, head: string, exec: ExecPort,
  destination?: { branch: string; head: string; prepared: (sha: string) => void | Promise<void> }): Promise<PipelineGitResult> {
  const accepted = pipeline.lastPassedCommit;
  if (!/^[0-9a-f]{40}$/i.test(head) || !/^[0-9a-f]{40}$/i.test(accepted)) {
    return { ok: false, error: "reconciling stage history requires exact commit SHAs" };
  }
  exec = withLiteralGitObjects(exec);
  const local = (await currentPipelineBranchHead(pipeline, exec));
  if (!local.ok) return local;
  if (local.sha !== head) return { ok: false, error: "the stage head moved before history reconciliation" };
  const repositoryIdentity = await repositoryCommitIdentity(pipeline.worktreeDir, exec, undefined, "lane", pipelineCommitDestination(pipeline));
  if (repositoryIdentity.refusal) return { ok: false, error: repositoryIdentity.refusal };
  const hasPrivacyPolicy = await repositoryHasPrivacyPolicy(pipeline.worktreeDir);
  // Check every commit this parent would reintroduce, including an unsafe
  // ancestor behind an admitted accepted tip. Unknown identities are refused
  // conservatively; values and partial metadata reads never enter the reason.
  const restored = await exec("git", ["log", "--no-use-mailmap", "--format=%H%x00%P%x00%an%x00%ae%x00%cn%x00%ce", `${head}..${accepted}`], pipeline.worktreeDir);
  const unreadableIdentity = { ok: false as const, error: "accepted commit identities could not be verified; history reconciliation refused (values withheld)" };
  if (restored.code !== 0) return unreadableIdentity;
  for (const line of restored.stdout.split("\n").filter(Boolean)) {
    const [commit, parents, ...fields] = line.split("\0");
    if (!/^[0-9a-f]{40}$/.test(commit) || !/^(?:[0-9a-f]{40}(?: [0-9a-f]{40})*)?$/.test(parents) || fields.length !== 4) return unreadableIdentity;
    for (const offset of [0, 2]) {
      if (hasPrivacyPolicy
        && (!admittedCommitMailbox(fields[offset], fields[offset + 1], offset === 0 ? "author" : "committer", parents ? parents.split(" ").length : 0, true)
          || publicationTextSafe(`${fields[offset]} ${fields[offset + 1]}`) === null)) return { ok: false,
        error: `history reconciliation refused to restore ${commit.slice(0, 12)} ${offset === 0 ? "author" : "committer"} identity; restored commits require publication-safe attribution (values withheld)` };
    }
    // Formatting with %B truncates at NUL and transcodes declared encodings.
    // Read the raw object with the gate's encoding policy, retaining every byte.
    const object = await exec("git", ["cat-file", "commit", commit], pipeline.worktreeDir, undefined, { stdoutEncoding: "latin1" });
    const unreadableMessage = { ok: false as const, error: "accepted commit messages could not be verified; history reconciliation refused (values withheld)" };
    if (object.code !== 0) return unreadableMessage;
    const bytes = Buffer.from(object.stdout, "latin1");
    const messageStart = bytes.indexOf("\n\n");
    if (messageStart < 0) return unreadableMessage;
    const encoding = /^encoding (.+)$/m.exec(bytes.subarray(0, messageStart).toString("ascii"))?.[1];
    if (encoding && !/^utf-?8$/i.test(encoding)) return unreadableMessage;
    if (hasPrivacyPolicy && !admittedPublicationMessage(bytes.subarray(messageStart + 2).toString("utf8"))) return { ok: false,
      error: `history reconciliation refused to restore ${commit.slice(0, 12)} commit message; restored commits require publication-safe messages (values withheld)` };
  }
  const branch = (await exec("git", ["symbolic-ref", "HEAD"], pipeline.worktreeDir));
  if (branch.code !== 0) return failure("pinning the reconciliation branch", branch);
  const ref = branch.stdout.trim();
  const tree = (await exec("git", ["rev-parse", `${head}^{tree}`], pipeline.worktreeDir));
  if (tree.code !== 0) return failure("reading the stage tree", tree);
  const cherry = (await exec("git", ["-c", "diff.ignoreSubmodules=none", "cherry", head, accepted], pipeline.worktreeDir));
  if (cherry.code !== 0) return failure("checking accepted patch history", cherry);
  const cherryLines = cherry.stdout.split("\n").filter((line) => line.startsWith("+ ") || line.startsWith("- "));
  const retainedByCherry = cherryLines.filter((line) => line.startsWith("- ")).map((line) => line.slice(2).trim());
  const replayedPatches: Array<{ commit: string; patch: ExactCommitPatch }> = [];
  const acceptedPatches = new Map<string, ExactCommitPatch>();
  for (const acceptedCommit of retainedByCherry) {
    const patch = (await exactCommitPatch(pipeline, acceptedCommit, exec));
    if (patch && "error" in patch) return { ok: false, error: patch.error };
    if (patch) acceptedPatches.set(acceptedCommit, patch);
  }
  if (retainedByCherry.length) {
    const candidates = (await exec("git", ["rev-list", "--no-merges", `${accepted}..${head}`], pipeline.worktreeDir));
    if (candidates.code !== 0) return failure("checking replayed commit patches", candidates);
    for (const candidate of candidates.stdout.split("\n").filter(Boolean)) {
      // Main-only commits can contain large unrelated assets. Read their small
      // path list first and avoid constructing a full patch unless it could
      // contain one of the accepted changes.
      const names = (await exec("git", ["diff-tree", "--root", "--no-commit-id", "--no-renames", "--name-only", "-r", "-z", candidate], pipeline.worktreeDir));
      if (names.code !== 0) return failure("reading replay candidate paths", names);
      const candidatePaths = new Set(names.stdout.split("\0").filter(Boolean));
      if (![...acceptedPatches.values()].some((patch) => patch.paths.some((file) => candidatePaths.has(file)))) continue;
      const patch = (await exactCommitPatch(pipeline, candidate, exec));
      if (patch && "error" in patch) return { ok: false, error: patch.error };
      if (patch) replayedPatches.push({ commit: candidate, patch });
    }
  }
  const dropped = cherryLines.filter((line) => line.startsWith("+ ")).map((line) => line.slice(2).trim());
  for (const acceptedCommit of retainedByCherry) {
    const acceptedPatch = acceptedPatches.get(acceptedCommit);
    // An empty commit has no patch to preserve. Its SHA need not block a
    // content-based rebase reconciliation.
    if (!acceptedPatch) continue;
    let matched = -1;
    for (let index = 0; index < replayedPatches.length; index++) {
      const replay = replayedPatches[index];
      if (replay.patch.signature !== acceptedPatch.signature
        || replay.patch.locations.length !== acceptedPatch.locations.length) continue;
      let sameLocation = true;
      for (let hunk = 0; hunk < replay.patch.locations.length; hunk++) {
        const replayLocation = replay.patch.locations[hunk];
        if (replayLocation.path !== acceptedPatch.locations[hunk].path) {
          sameLocation = false;
          break;
        }
        const mapped = (await mapReplayPatchLocation(pipeline, acceptedCommit, replay.commit, replayLocation, exec));
        if (mapped && typeof mapped === "object") return { ok: false, error: mapped.error };
        if (mapped === null || mapped !== acceptedPatch.locations[hunk].start) {
          sameLocation = false;
          break;
        }
      }
      if (sameLocation) {
        matched = index;
        break;
      }
    }
    if (matched === -1) dropped.push(acceptedCommit);
    else replayedPatches.splice(matched, 1);
  }
  const merges = (await exec("git", ["rev-list", "--min-parents=2", "--parents", `${head}..${accepted}`], pipeline.worktreeDir));
  if (merges.code !== 0) return failure("checking accepted merge history", merges);
  let replayedCheckpoints: string[] | undefined;
  const droppedMerges: string[] = [];
  for (const line of merges.stdout.trim().split("\n").filter(Boolean)) {
    const [merge, firstParent, ...otherParents] = line.split(" ");
    const trees = (await exec("git", ["rev-parse", `${merge}^{tree}`], pipeline.worktreeDir));
    if (trees.code !== 0) return failure("checking accepted merge content", trees);
    const mergeTree = trees.stdout.trim().split("\n")[0];
    // Compare against all automatically merged parents: a first-parent-only
    // baseline misses resolutions that exclude side-parent changes.
    const reconstructed = (await compareStageTrees(pipeline, firstParent, otherParents[0], exec,
      { parents: otherParents.slice(1), resolvedTree: mergeTree, resolvedCommit: accepted, candidate: head }));
    if (reconstructed.code !== 0 && reconstructed.code !== 1) return failure("reconstructing accepted merge content", reconstructed);
    const resolutionPaths = reconstructed.resolutionPaths;
    if (!resolutionPaths || resolutionPaths.some((file) => file.includes("\uFFFD"))) {
      return { ok: false, error: "accepted merge resolution paths could not be proven" };
    }
    if (resolutionPaths.length === 0 || reconstructed.resolutionPreserved) continue;
    if (!replayedCheckpoints) {
      const candidates = (await exec("git", ["rev-list", `${accepted}..${head}`], pipeline.worktreeDir));
      if (candidates.code !== 0) return failure("checking replayed merge history", candidates);
      replayedCheckpoints = candidates.stdout.trim().split("\n").filter((sha) => sha && sha !== head);
    }
    // Unique resolutions may survive in linear or merged history before later
    // builder edits. A checkpoint must already contain the parents' patches;
    // an older main revision can coincidentally match a later resolution.
    let preserved = false;
    for (const replay of [head, ...replayedCheckpoints]) {
      const compared = (await exec("git", ["--literal-pathspecs", "diff", "--quiet", "--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=none",
        replay, accepted, "--", ...resolutionPaths], pipeline.worktreeDir));
      if (compared.code !== 0 && compared.code !== 1) return failure("comparing replayed merge resolutions", compared);
      if (compared.code === 0) {
        if (replay !== head) {
          const parents = (await exec("git", ["-c", "diff.ignoreSubmodules=none", "cherry", replay, merge], pipeline.worktreeDir));
          if (parents.code !== 0) return failure("checking resolution checkpoint ancestry", parents);
          if (parents.stdout.split("\n").some((line) => line.startsWith("+ "))) continue;
        }
        preserved = true;
        break;
      }
    }
    if (!preserved) droppedMerges.push(merge);
  }
  let missing = droppedMerges.length > 0;
  if (dropped.length > 0) {
    // Squashed patches may still be preserved in the final tree. Unique merge
    // resolutions were checked separately, including exclusions and conflicts.
    const merged = (await compareStageTrees(pipeline, head, accepted, exec));
    if (merged.code !== 0 && merged.code !== 1) return failure("comparing accepted stage content", merged);
    missing ||= merged.code !== 0 || merged.stdout.split("\0")[0].trim() !== tree.stdout.trim();
  }
  if (missing) {
    return { ok: false, error: `stage head ${shortId(head)} does not preserve accepted head ${shortId(accepted)}; dropped accepted commits: ${[...dropped, ...droppedMerges].map(shortId).join(", ")}; accepted content is missing or conflicts with the stage tree` };
  }
  const identity = repositoryIdentity;
  const commit = (await exec("git", ["commit-tree", tree.stdout.trim(), "-p", head, "-p", accepted,
    "-m", `pipeline(${pipeline.id}): reconcile rebased stage`, ...(identity.coauthor ? ["-m", identity.coauthor] : [])], pipeline.worktreeDir, identity.env));
  if (commit.code !== 0) return failure("recording the stage reconciliation merge", commit);
  const sha = commit.stdout.trim();
  if (!/^[0-9a-f]{40}$/i.test(sha)) return { ok: false, error: "reconciliation did not produce an exact commit SHA" };
  const current = (await currentPipelineBranchHead(pipeline, exec));
  if (!current.ok) return current;
  if (current.sha !== head) return { ok: false, error: "the stage head moved during history reconciliation" };
  const currentBranch = (await exec("git", ["symbolic-ref", "HEAD"], pipeline.worktreeDir));
  if (currentBranch.code !== 0 || currentBranch.stdout.trim() !== ref) {
    return { ok: false, error: "the stage branch moved during history reconciliation" };
  }
  // Branch adoption preserves the stage's own ref. Its caller owns and fences
  // the destination, and durably records this merge before changing that ref.
  await destination?.prepared(sha);
  const update = await exec("git", ["update-ref", "-m", "pipeline: reconcile rebased stage", destination ? `refs/heads/${destination.branch}` : ref, sha, destination?.head ?? head], pipeline.worktreeDir);
  if (update.code !== 0) return failure("fencing the stage reconciliation merge", update);
  return { ok: true, sha };
}

export async function resetPipelineStage(pipeline: Pipeline, exec: ExecPort): Promise<PipelineGitResult> {
  if (!pipeline.lastPassedCommit) return { ok: false, error: "the pipeline has no passed-stage commit" };
  const reset = (await exec("git", ["reset", "--hard", pipeline.lastPassedCommit], pipeline.worktreeDir));
  if (reset.code !== 0) return failure("resetting the pipeline stage", reset);
  const clean = (await exec("git", ["clean", "-fd"], pipeline.worktreeDir));
  if (clean.code !== 0) return failure("cleaning the pipeline stage", clean);
  return { ok: true, sha: pipeline.lastPassedCommit };
}

const DIRTY_PIPELINE_WORKTREE = "the pipeline worktree has uncommitted changes; choose whether to commit or discard them before retrying";

/** Whether a stored refusal is the dirty-checkout one. Records written before
 * the text lost its last word still say "retrying review". */
export function dirtyPipelineWorktree(error: string): boolean {
  return error === DIRTY_PIPELINE_WORKTREE || error === `${DIRTY_PIPELINE_WORKTREE} review`;
}

/** Returns the clean checked-out SHA only when this worktree still owns its
    persisted branch. Review evidence must name this exact revision. */
export async function currentPipelineBranchHead(pipeline: Pipeline, exec: ExecPort): Promise<PipelineGitResult> {
  const checkout = await cleanPipelineCheckout(pipeline, exec);
  return checkout.ok ? { ok: true, sha: checkout.sha } : checkout;
}

async function cleanPipelineCheckout(pipeline: Pipeline, exec: ExecPort, exact = false): Promise<
  { ok: true; sha: string; branch: string } | { ok: false; error: string }
> {
  const literalExec = withLiteralGitObjects(exec);
  if (!validPipelineBranch(pipeline.branch)) return { ok: false, error: "the pipeline branch is invalid" };
  if (exact) {
    const identity = ["rev-parse", "--path-format=absolute"];
    const checkout = await literalExec("git", [...identity, "--show-toplevel", "--git-common-dir"], pipeline.worktreeDir);
    const source = await literalExec("git", [...identity, "--git-common-dir"], pipeline.repoDir);
    if (checkout.code !== 0) return failure("identifying the lane checkout", checkout);
    if (source.code !== 0) return failure("identifying the lane repository", source);
    const [root, commonDir] = checkout.stdout.trimEnd().split("\n");
    const mismatch = { ok: false as const, error: "the checkout does not belong to this lane repository; restore the lane worktree before retrying" };
    if (!root || !commonDir) return mismatch;
    try {
      const [actualRoot, expectedRoot, actualRepo, expectedRepo] = await Promise.all(
        [root, pipeline.worktreeDir, commonDir, source.stdout.trimEnd()].map(name => fs.promises.realpath(name)));
      if (actualRoot !== expectedRoot || actualRepo !== expectedRepo) return mismatch;
    } catch { return mismatch; }
  }
  const status = (await literalExec("git", ["status", "--porcelain",
    ...(exact ? ["--untracked-files=normal", "--ignore-submodules=none"] : []), "--", ".", ...CONTROLLER_ARTIFACT_PATHSPECS], pipeline.worktreeDir));
  if (status.code !== 0) return failure("checking the pipeline worktree", status);
  if (status.stdout.trim()) return { ok: false, error: DIRTY_PIPELINE_WORKTREE };
  const branch = (await literalExec("git", ["branch", "--show-current"], pipeline.worktreeDir));
  if (branch.code !== 0) return failure("checking the pipeline branch", branch);
  const checkedOut = branch.stdout.trim();
  const deliveryBranch = pipeline.delivery?.disposition === "owner"
    ? pipeline.delivery.target.branch.replace(/^refs\/heads\//, "") : null;
  if (checkedOut !== pipeline.branch && checkedOut !== deliveryBranch) {
    return { ok: false, error: "the pipeline worktree is not checked out on its pipeline or delivery branch" };
  }
  const head = (await literalExec("git", ["rev-parse", "HEAD"], pipeline.worktreeDir));
  if (head.code !== 0) return failure("resolving the pipeline branch HEAD", head);
  const sha = head.stdout.trim();
  if (!/^[0-9a-f]{40}$/i.test(sha)) return { ok: false, error: "resolving the pipeline branch HEAD: expected an exact commit SHA" };
  return { ok: true, sha, branch: checkedOut };
}

/** Resolve the requested object locally or fetch the lane's configured delivery
    ref. The request pins the commit across fetch, checkout, and controller replay. */
export async function alignPipelineSkipHead(pipeline: Pipeline, sha: string, exec: ExecPort): Promise<PipelineGitResult> {
  if (!/^[0-9a-f]{40}$/.test(sha)) return { ok: false, error: "skip-stage requires the full accepted commit SHA" };
  const { worktreeDir: cwd, delivery, lastPassedCommit } = pipeline;
  const git = withLiteralGitObjects(exec);
  const local = await cleanPipelineCheckout(pipeline, exec, true);
  if (!local.ok) return local;
  const resolvesToCommit = async () => {
    const object = await git("git", ["rev-parse", "--verify", `${sha}^{commit}`], cwd);
    return object.code === 0 && object.stdout.trim() === sha;
  };
  if (!await resolvesToCommit()) {
    if (delivery?.disposition === "owner" && delivery.active && delivery.publish === "enabled"
      && delivery.ownerId === pipeline.id && delivery.target.remote) {
      const fetched = await git("git", ["fetch", "--no-tags", "--no-write-fetch-head", "--refmap=", "--",
        delivery.target.remote, delivery.target.branch], cwd);
      if (fetched.code !== 0) return failure("fetching the accepted commit from the lane delivery branch", fetched);
    }
    if (!await resolvesToCommit()) return { ok: false, error: `accepted commit ${sha} is unavailable; check the SHA or make the commit available on the lane delivery branch` };
  }
  for (const [before, description] of [[lastPassedCommit, "the last accepted stage commit"], [local.sha, "the checked-out HEAD"]]) {
    if (before === sha) continue;
    const ancestor = await git("git", ["merge-base", "--is-ancestor", before, sha], cwd);
    if (ancestor.code === 1) return { ok: false, error: `accepted commit ${sha} does not descend from ${description} ${before}; reconcile the branch and retry with the intended commit` };
    if (ancestor.code !== 0) return failure(`checking ancestry from ${description}`, ancestor);
  }
  if (local.sha === sha) return verifyPipelineSkipHead(pipeline, sha, exec, local.branch);
  const beforeWrite = await cleanPipelineCheckout(pipeline, exec, true);
  if (!beforeWrite.ok) return beforeWrite;
  if (beforeWrite.sha !== local.sha || beforeWrite.branch !== local.branch) {
    return { ok: false, error: "the skip checkout moved during verification; read the current branch and HEAD before retrying" };
  }
  const merged = await git("git", ["merge", "--ff-only", "--no-overwrite-ignore", "--no-autostash", sha], cwd);
  if (merged.code !== 0) return failure("fast-forwarding the skip checkout to the accepted commit", merged);
  return verifyPipelineSkipHead(pipeline, sha, exec, local.branch);
}

export async function verifyPipelineSkipHead(pipeline: Pipeline, sha: string, exec: ExecPort, branch?: string): Promise<PipelineGitResult> {
  const current = await cleanPipelineCheckout(pipeline, exec, true);
  if (!current.ok) return current;
  if (current.sha !== sha || (branch !== undefined && current.branch !== branch)) {
    return { ok: false, error: `the skip checkout moved; verify the lane branch and restore its clean checkout at ${sha} before retrying` };
  }
  return { ok: true, sha };
}

export type PipelineRemoteHeadResult =
  | { ok: true; sha: string }
  | { ok: false; error: string; transient: boolean };

/** Reads the authoritative remote pipeline branch without relying on a stale
    tracking ref. Approval fences use this alongside the clean local HEAD. The
    read is time-bounded like the publication read: an unbounded `ls-remote`
    waited out a two-minute SSH connect timeout while holding the pipeline
    mutation (#1692). */
export async function currentPipelineRemoteBranchHead(pipeline: Pipeline, exec: ExecPort): Promise<PipelineRemoteHeadResult> {
  if (!validPipelineBranch(pipeline.branch)) return { ok: false, error: "the pipeline branch is invalid", transient: false };
  const remote = (await readRemotePipelineBranch(pipeline, exec, "checking the remote pipeline branch"));
  if (!remote.ok) return { ok: false, error: remote.error, transient: networkFailureIsTransient(remote.error) };
  if (!/^[0-9a-f]{40}$/i.test(remote.sha)) return { ok: false, error: "the remote pipeline branch has no exact commit SHA", transient: false };
  return { ok: true, sha: remote.sha };
}

/** Why a reviewed head cannot replace the lane's passed commit: it must keep
 * every commit the delivery branch holds now and the one last recorded as
 * published. An absent branch has published nothing. The publisher repeats
 * the fast-forward check when it pushes. */
export async function publishedHistoryRefusal(pipeline: Pipeline, accepted: string, exec: ExecPort): Promise<string | null> {
  const git = withLiteralGitObjects(exec);
  const remote = pipeline.delivery?.target.remote || "origin";
  const branchRef = pipeline.delivery?.target.branch || `refs/heads/${pipeline.branch}`;
  // Naming the ref twice selects the exact-ref parser: ls-remote also matches
  // branches that merely end in this name.
  const tip = await readRemotePipelineBranch(pipeline, exec, "reading the delivery branch", branchRef);
  if (!tip.ok) return `${tip.error}; nothing was accepted, repeat publish once the delivery remote answers`;
  if (tip.sha && (await git("git", ["cat-file", "-e", `${tip.sha}^{commit}`], pipeline.worktreeDir)).code !== 0) {
    const fetched = await git("git", ["fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", remote, branchRef],
      pipeline.worktreeDir, undefined, { timeoutMs: 10_000 });
    if (fetched.code !== 0) return "could not fetch the delivery branch; nothing was accepted, repeat publish once the delivery remote answers";
  }
  for (const published of new Set([tip.sha, pipeline.publishedCommit])) {
    if (!published) continue;
    const kept = await git("git", ["merge-base", "--is-ancestor", published, accepted], pipeline.worktreeDir);
    if (kept.code === 1) return `acceptedSha drops commit ${published}, which is already published on the delivery branch; merge ${published} into the lane worktree and use publish with the new clean HEAD, or use resolve-decision to continue in a fresh attempt; both tips are preserved`;
    if (kept.code !== 0) return `could not verify that acceptedSha keeps published commit ${published}; use resolve-decision to continue in a fresh attempt; both tips are preserved`;
  }
  return null;
}

/** The reviewed replacement is one commit on the original boundary or
 * its published base-branch successor. A squash also preserves the exact
 * corrective tree, including only a clean integration of the new base. */
export async function verifyPublicationRewrite(pipeline: Pipeline, accepted: string, exec: ExecPort, refused = pipeline.lastPassedCommit): Promise<PipelineGitResult> {
  const git = withLiteralGitObjects(exec);
  const boundaryError = { ok: false as const, error: "the refused commit and acceptedSha must share the same single published parent or lane base, or the replacement must rebase onto the advanced base branch and keep that history" };
  if (refused === accepted || !/^[0-9a-f]{40}$/.test(refused) || !/^[0-9a-f]{40}$/.test(accepted)) return boundaryError;
  const commits = await git("git", ["show", "-s", "--no-show-signature", "--no-notes", "--format=%H %P", refused, accepted, "--"], pipeline.worktreeDir);
  const [refusedLine, acceptedLine] = commits.stdout.trim().split("\n");
  const parent = refusedLine?.split(" ")[1];
  const replacementParent = acceptedLine?.split(" ")[1];
  if (commits.code !== 0 || !parent || !replacementParent || !/^[0-9a-f]{40}$/.test(parent) || !/^[0-9a-f]{40}$/.test(replacementParent)
    || commits.stdout.trim() !== `${refused} ${parent}\n${accepted} ${replacementParent}`) return boundaryError;
  const rebased = parent !== replacementParent;
  if (rebased && (replacementParent === refused || !validBaseBranch(pipeline.baseBranch))) return boundaryError;
  const advertised = await git("git", ["ls-remote", "--refs", "--", pipeline.delivery!.target.remote], pipeline.worktreeDir,
    pipelineLiteralGitEnv(), { timeoutMs: parseInt(REMOTE_READ_TIMEOUT) * 1_000 });
  if (advertised.code !== 0) return failure("checking whether the refused commit was published", advertised);
  for (const row of advertised.stdout.trim().split("\n").filter(Boolean)) {
    const [tip, ref, extra] = row.trim().split(/\s+/);
    if (!/^[0-9a-f]{40}$/i.test(tip) || !ref?.startsWith("refs/") || extra) {
      return { ok: false, error: "the remote did not return exact advertised refs for the refused commit check" };
    }
    const known = await git("git", ["cat-file", "-e", `${tip}^{commit}`], pipeline.worktreeDir);
    if (known.code !== 0) {
      const fetched = await git("git", ["fetch", "--no-tags", "--no-write-fetch-head", "--refmap=", "--",
        pipeline.delivery!.target.remote, tip], pipeline.worktreeDir, pipelineLiteralGitEnv(),
      { timeoutMs: parseInt(REMOTE_READ_TIMEOUT) * 1_000 });
      if (fetched.code !== 0) return failure("fetching an advertised remote ref for the refused commit check", fetched);
    }
    const reachable = await git("git", ["merge-base", "--is-ancestor", refused, tip], pipeline.worktreeDir);
    if (reachable.code === 0) return { ok: false, error: "the refused commit is already reachable from an advertised remote ref" };
    if (reachable.code !== 1) return failure("checking remote reachability of the refused commit", reachable);
  }
  const remote = await readRemotePipelineBranch(pipeline, git, "checking the remote pipeline branch",
    rebased ? `refs/heads/${pipeline.baseBranch}` : pipeline.delivery!.target.branch);
  if (!remote.ok) return remote;
  if (parent !== (remote.sha || (pipeline.publishedCommit ? "" : pipeline.baseRef))) return boundaryError;
  if (rebased) {
    // The branch can move between the advertised-ref scan and this exact read.
    if (replacementParent !== remote.baseSha) return boundaryError;
    const kept = await git("git", ["merge-base", "--is-ancestor", parent, replacementParent], pipeline.worktreeDir);
    const removed = await git("git", ["merge-base", "--is-ancestor", refused, replacementParent], pipeline.worktreeDir);
    if (kept.code !== 0 || removed.code !== 1) return boundaryError;
  }
  if (pipeline.publishedCommit && pipeline.publishedCommit !== parent) {
    const recorded = await git("git", ["merge-base", "--is-ancestor", pipeline.publishedCommit, parent], pipeline.worktreeDir);
    if (recorded.code !== 0) return { ok: false, error: "the remote parent does not preserve the lane's recorded published history" };
  }
  if (refused !== pipeline.lastPassedCommit) {
    const proof = await git("git", ["show", "-s", "--no-show-signature", "--no-notes", "--format=%T %P",
      pipeline.lastPassedCommit, accepted, "--"], pipeline.worktreeDir);
    const [passed, replacement] = proof.stdout.trim().split("\n");
    const tree = passed?.split(" ")[0];
    const squashError = { ok: false as const, error: "the squash must preserve the tree of the single follow-up to the refused commit" };
    if (proof.code !== 0 || !tree || !/^[0-9a-f]{40}$/.test(tree) || passed !== `${tree} ${refused}`) return squashError;
    let expected = tree;
    if (rebased) {
      const merged = await compareStageTrees(pipeline, pipeline.lastPassedCommit, replacementParent, git);
      if (merged.code !== 0) return squashError;
      expected = merged.stdout.split("\0")[0]!.trim();
    }
    if (replacement !== `${expected} ${replacementParent}`) return squashError;
  }
  const checkout = await cleanPipelineCheckout(pipeline, exec, true);
  if (!checkout.ok) return checkout;
  if (checkout.sha !== accepted) return { ok: false, error: "the lane worktree moved during rewrite verification" };
  return { ok: true, sha: accepted };
}

export type PipelinePublishResult = PipelinePublicationResult;

/** A captured stream can end before PEM's footer. Consume an opened block
    through EOF before the shared redactor and before any output bounding. */
function redactPublicationText(text: string): string {
  return redactMonitorText(text.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    "[redacted-private-key]"));
}

function redactPublicationOutput(stdout: string, stderr: string): string {
  const streams = [stdout, stderr];
  const openers = streams.map((stream) => stream.search(/-----BEGIN [A-Z ]*PRIVATE KEY-----/));
  // Captured streams have no shared ordering. Even a complete armor block
  // can have its body on the other stream. Once a key opens, only its own
  // prefix is proven safe; the footer cannot prove the other bytes safe.
  // With openers on both streams, either prefix can contain the other key's
  // body. No captured prefix is safe to retain in that case.
  if (openers.every((index) => index !== -1)) return "[redacted-private-key]";
  if (openers.some((index) => index !== -1)) return streams.map((stream, i) => openers[i] === -1 ? ""
    : redactPublicationText(`${stream.slice(0, openers[i])}[redacted-private-key]`)).join("\n").trim();
  return redactPublicationText(`${stdout}\n${stderr}`).trim();
}

function publicationFailureDetail(failure: PipelinePublicationFailure): string {
  const status = failure.code === null ? `signal ${failure.signal ?? "unknown"}` : `exit ${failure.code}`;
  const cause = failure.memoryAdmissionDeferred ? `${PUBLICATION_MEMORY_DEFERRAL}\n` : "";
  return redactPublicationText(`${cause}${failure.step}: ${status} (${failure.durationMs} ms)\n${failure.outputTail || "no output"}`);
}

/** What stopped a publication, in one line a person can act on. The hook's
    phase markers name the phase; `(fail)` lines name tests. */
export function publicationFailureCause(failure: PipelinePublicationFailure): string {
  const status = failure.code === null ? `signal ${failure.signal ?? "unknown"}` : `exit ${failure.code}`;
  if (publicationEnvironmentFailure({ error: "", failure })) return dependencyInstallFailure({ code: failure.code, stdout: "", stderr: failure.outputTail });
  const lines = failure.outputTail.split("\n").map((line) => line.trim());
  const transport = publicationTransportLine(failure.outputTail);
  if (transport) return `git push was refused (${status}): ${transport.slice(0, 160)}`;
  if (failure.admissionDeadline && failure.retryableDeadline) return "waiting for CPU admission for publication checks";
  const phase = publicationFailurePhase(failure);
  const failed = [...new Set(lines.filter((line) => line.startsWith("(fail) ") || (line.startsWith("NEW ") && !line.includes("<runner error>")))
    .map((line) => line.slice(line.startsWith("NEW ") ? 4 : 7).replace(/ \[[\d.]+m?s\]$/, "")))];
  const tests = failed.length ? `, ${failed.length} failing test${failed.length === 1 ? "" : "s"}, first: ${clipPublicationText(failed[0]!, 120)}` : "";
  const runner = runnerNoVerdict(failure.outputTail);
  const lost = runner ? `; the gate runner returned no verdict: ${runner}` : "";
  if (phase) return `the repository's pre-push hook failed in its "${phase}" phase (${status}${tests}${lost})`;
  if (runner) return `git push was refused (${status}${tests}${lost})`;
  const last = lines.filter(line => line && !/^Everything up-to-date$/i.test(line)).at(-1);
  return `git push was refused (${status}${tests})${last ? `: ${last.slice(0, 160)}` : ""}`;
}

/** The remote gate runner's line for a started run that lost its verdict
    (scripts/gate-runner/client.ts); its retries run on this machine. */
function runnerNoVerdict(output: string): string | null {
  return /^gate-runner: no verdict: ([^\n]{1,160})/m.exec(output)?.[1] ?? null;
}

/** The hook's line for a decisive check its push budget stopped before a
    verdict (NO_VERDICT_PREFIX in scripts/local-gate.ts): the push was
    interrupted, it was not refused. */
const HOOK_NO_VERDICT = /^pre-push: no verdict within the push budget of (\d+) s: "([^"\n]{1,80})"/m;
/** The budget and the check the hook stopped, from its own no-verdict line. */
export function hookBudgetStop(output: string): { ms: number; check: string } | null {
  const match = HOOK_NO_VERDICT.exec(output);
  return match ? { ms: Number(match[1]) * 1000, check: match[2]! } : null;
}

/** A push that was stopped before it reached the remote, in one line: what
    ended it and which phase the hook had announced. Evidence is absent when
    the Viewer itself died with the push. */
export function publicationInterruptionCause(failure?: PipelinePublicationFailure): string {
  if (failure?.memoryAdmissionDeferred) return PUBLICATION_MEMORY_DEFERRAL;
  if (failure?.roleMemoryBusy) return PUBLICATION_ROLE_MEMORY_BUSY;
  if (failure?.privacyConfigurationFault) return "the privacy gate could not read its own configuration (configuration_error) and judged nothing; the push did not reach the remote";
  const phase = failure ? publicationFailurePhase(failure) : null;
  const runner = failure ? runnerNoVerdict(failure.outputTail) : null;
  // The hook's last phase marker is its admission line when the checks ran remotely.
  if (runner) return `the gate runner returned no verdict for the hook's checks (${runner}), and the push did not reach the remote`;
  if (failure?.hookBudgetMs) {
    const budget = `the pre-push hook's ${Math.round(failure.hookBudgetMs / 60_000)}-minute budget ran out`;
    // The check the hook named is exact; the last phase marker is a group at best.
    if (failure.hookStoppedCheck) return `${budget} before its "${failure.hookStoppedCheck}" check reached a verdict, and the push did not reach the remote`;
    return `${budget}${phase ? ` while its "${phase}" phase was still running` : ""}; it stopped without a verdict and the push did not reach the remote`;
  }
  const ended = failure?.timedOutMs ? `the push ran past its ${Math.round(failure.timedOutMs / 60_000)}-minute limit`
    : failure?.signal ? `the push was ended by ${failure.signal}` : "the push was interrupted";
  return `${ended}${phase ? ` in the hook's "${phase}" phase` : ""} and did not reach the remote`;
}

/** A repository hook is the project's own gate and runs as it would from a
    person's shell. The Viewer's private settings (its interface language, its
    launcher handoff, its token, its state owner) are no part of that: a test
    the hook runs reads them and fails for a reason no branch can fix. Gate
    slot and privacy settings are the hook's own inputs and stay, and so does
    a publication identity or commit guard handed to this process. Anything
    else a publication command needs (forge credentials, say) is spread over
    this result, so the Viewer's settings are removed first. */
export function pipelinePublicationHookEnv(source: NodeJS.ProcessEnv = process.env): Partial<NodeJS.ProcessEnv> {
  const env: Partial<NodeJS.ProcessEnv> = {};
  for (const key of Object.keys(source)) {
    if (key === "NODE_ENV" || key === "NEXT_PHASE" || key === "NEXT_RUNTIME" || /^__NEXT_/.test(key)
      || (/^(?:LLV|DELEGATUS)_/.test(key) && !/^(?:LLV_(?:GATE|PRIVACY)_|(?:LLV|DELEGATUS)_PUBLICATION_|LLV_AGENT_GIT_GUARD_DIR$|LLV_DOCKER_NSENTER_SHIMS$|(?:LLV|DELEGATUS)_(?:AGENT_CPU$|CPU_PRESSURE|WORK_(?:SCOPE_)?CPU_QUOTA$))/.test(key))) env[key] = undefined;
  }
  // local-gate replaces HOME and XDG_CACHE_HOME before starting checks. Pin
  // package caches now, while the Viewer still has the machine environment.
  const home = source.HOME?.trim() || os.homedir();
  env.BUN_INSTALL_CACHE_DIR = source.BUN_INSTALL_CACHE_DIR?.trim() || path.join(home, ".bun", "install", "cache");
  env.UV_CACHE_DIR = source.UV_CACHE_DIR?.trim() || path.join(source.XDG_CACHE_HOME?.trim() || path.join(home, ".cache"), "uv");
  env.PIP_CACHE_DIR = source.PIP_CACHE_DIR || defaultPipCacheDir(source, home);
  const goPath = source.GOPATH?.split(path.delimiter).map(value => value.trim()).find(Boolean) || path.join(home, "go");
  env.GOMODCACHE = source.GOMODCACHE?.trim() || path.join(goPath, "pkg", "mod");
  env.GOCACHE = source.GOCACHE?.trim() || packageCacheDefaults(source).GOCACHE;
  env.GOTOOLCHAIN = source.GOTOOLCHAIN?.trim() || "auto";
  if (source.LLV_DOCKER_NSENTER_SHIMS === "1") env.LLV_DOCKER_NSENTER_SHIMS = "1";
  return env;
}

/** Tracked files the accepted head changes against the base branch as this
    worktree last fetched it. Null when the comparison cannot be made. */
async function publicationChangedPaths(pipeline: Pipeline, acceptedSha: string, exec: ExecPort,
  baseBranch = pipeline.baseBranch || DEFAULT_PIPELINE_BASE_BRANCH): Promise<string[] | null> {
  const base = await exec("git", ["merge-base", acceptedSha, `refs/remotes/origin/${baseBranch}`], pipeline.worktreeDir);
  const from = base.code === 0 && /^[0-9a-f]{40}$/i.test(base.stdout.trim()) ? base.stdout.trim() : null;
  if (!from) return null;
  const diff = await exec("git", ["diff", "--no-renames", "--name-only", "-z", from, acceptedSha], pipeline.worktreeDir);
  return diff.code === 0 && (!diff.stdout || diff.stdout.endsWith("\0")) ? diff.stdout.split("\0").filter(Boolean) : null;
}

/** Only repositories using this comparator opt into its measured budget.
 * Read metadata asynchronously, then recheck the accepted head before push.
 * Unknown scope reserves the larger finite budget; the hook still must judge
 * every selected check. Its base is origin/main, including on custom lanes. */
async function publicationBudget(pipeline: Pipeline, acceptedSha: string, exec: ExecPort): Promise<{ ms: number; recheck: boolean }> {
  return withViewerOperation("pipelines.evidence", () => performanceSpans.wait("controller.git-wait", async () => {
    try {
      if (!(await fs.promises.stat(path.join(pipeline.worktreeDir, "scripts/local-gate-tests.ts"))).isFile()) {
        return { ms: DEFAULT_PUBLICATION_PUSH_MS, recheck: false };
      }
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return { ms: DEFAULT_PUBLICATION_PUSH_MS, recheck: false };
      return { ms: PIPELINE_PUBLICATION_PUSH_MS, recheck: true };
    }
    const changed = await publicationChangedPaths(pipeline, acceptedSha, exec, DEFAULT_PIPELINE_BASE_BRANCH);
    const retryAfterDeadline = pipeline.publicationRecovery?.[acceptedSha]?.history
      .some(entry => entry.cause === "infrastructure-deadline") ?? false;
    return { ms: publicationPushBudgetMs(changed, retryAfterDeadline), recheck: true };
  }));
}

const REMOTE_READ_TIMEOUT = "5s";
export function appendGitConfigOverride(env: Record<string, string | undefined>, key: string, value: string): boolean {
  const count = Number(env.GIT_CONFIG_COUNT ?? "0");
  if (!Number.isInteger(count) || count < 0 || count > 64) return false;
  env.GIT_CONFIG_COUNT = String(count + 1);
  env[`GIT_CONFIG_KEY_${count}`] = key;
  env[`GIT_CONFIG_VALUE_${count}`] = value;
  return true;
}
/** A child can retain both inherited kernel fences after its Viewer exits.
    Probe the shared inode and the unique run fence without waiting. The
    executor's own command deadline still owns cancellation and cleanup. */
function publicationChildHoldsLock(operation: NonNullable<Pipeline["delivery"]>["operation"]): boolean {
  const executor = operation?.executor;
  if (!executor?.lockIdentity || !executor.runLock || executor.finished) return false;
  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(executor.lock, "r");
    if (publicationLockIdentity(descriptor) !== executor.lockIdentity) return false;
    const shared = tryLockFenceExclusive({ fd: descriptor, filename: executor.lock });
    if (shared) { shared.release(); return false; }
    fs.closeSync(descriptor);
    descriptor = undefined;
    descriptor = fs.openSync(executor.runLock.path, "r");
    if (publicationLockIdentity(descriptor) !== executor.runLock.identity) return false;
    const acquired = tryLockFenceExclusive({ fd: descriptor, filename: executor.runLock.path });
    if (acquired) { acquired.release(); return false; }
    return true;
  } catch { /* Unknown ownership supplies no new liveness evidence. */ }
  finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
  return false;
}

function publicationCommandExpired(operation: NonNullable<Pipeline["delivery"]>["operation"]): boolean {
  const command = operation?.executor?.command;
  const now = Date.now();
  if (!command) return false;
  const deadline = Date.parse(command.deadline);
  if (!Number.isFinite(deadline)) return true;
  if (now < deadline) return false;
  try { return now >= deadline + cpuWaitElapsed(command.waitRoot, now, CPU_WAIT_MAX_ENTRIES, CPU_WAIT_MAX_TOTAL_BYTES); }
  catch {
    // The fairness aging threshold is not an admission deadline. When bounded
    // accounting is unknown, retain a finite recovery window instead.
    let confirmed = 0;
    try { confirmed = cpuWaitConfirmedElapsed(command.waitRoot, now); } catch { /* Unknown credit stays finite. */ }
    return now >= deadline + confirmed + CPU_WAIT_UNKNOWN_RECOVERY_MS;
  }
}

function legacyPublicationExpired(progressAt: number, now: number): boolean {
  // Old records have no per-command deadline. The publication command budget
  // plus one bounded CPU admission wait is a finite recovery ceiling.
  return !Number.isFinite(progressAt) || now >= progressAt + PIPELINE_PUBLICATION_PUSH_MS + CPU_WAIT_UNKNOWN_RECOVERY_MS;
}

/** New runs prove their inherited fence even with a fresh shared heartbeat.
    Legacy records retain the finite heartbeat recovery window. */
export function pipelinePublicationInFlight(pipeline: Pipeline, reacquired = false): PipelinePublishResult {
  const delivery = pipeline.delivery!;
  const operation = delivery.operation!;
  if (operation.epoch !== delivery.epoch) return { ok: false, error: "publication owner or epoch changed" };
  let progressAt = Date.parse(pipeline.createdAt);
  try {
    const stat = fs.statSync(operation.executor!.lock);
    if (`${stat.dev}:${stat.ino}` === operation.executor?.lockIdentity) progressAt = stat.mtimeMs;
  } catch { /* A missing lock supplies no progress evidence. */ }
  const age = Math.max(0, Date.now() - progressAt);
  const bound = (parseInt(BASE_FETCH_TIMEOUT) + 2 * parseInt(REMOTE_READ_TIMEOUT)) * 1_000;
  const expired = operation.executor?.command
    ? publicationCommandExpired(operation)
    : legacyPublicationExpired(progressAt, Date.now());
  if (expired || reacquired || (operation.executor?.runLock ? !publicationChildHoldsLock(operation) : (!Number.isFinite(age) || age > bound))) return { ok: false,
    error: `publication ${operation.id} has no progress for ${Number.isFinite(age) ? `${Math.floor(age / 1_000)}s` : "an unknown age"}; reconcile through takeover with expectedOwner ${delivery.ownerId} and expectedEpoch ${delivery.epoch} once the publisher exits${expired ? "; its recorded command deadline has expired" : ""}` };
  return { ok: true, sha: operation.sha, remote: "unreachable",
    detail: `publishing the passed stage, in progress since ${new Date(progressAt).toISOString()} (operation ${operation.id})` };
}

/** A publication tick gets one remote read bounded by the portable executor.
    The engine tick owns retries; this adapter never waits between attempts.
    Answers "" when the remote has no such branch. */
export async function readRemotePipelineBranch(
  pipeline: Pipeline,
  exec: ExecPort,
  step: string,
  baseRef?: string,
  baseRemote?: string,
): Promise<{ ok: true; sha: string; baseSha?: string } | { ok: false; error: string }> {
  if (pipeline.delivery && !pipeline.delivery.target.remote) return { ok: true, sha: "" };
  const remote = pipeline.delivery?.target.remote || "origin";
  const branchRef = pipeline.delivery?.target.branch || `refs/heads/${pipeline.branch}`;
  if (baseRef && baseRemote && baseRemote !== remote) {
    const destination = await exec("git", ["ls-remote", "--heads", remote, branchRef], pipeline.worktreeDir, undefined,
      { timeoutMs: parseInt(REMOTE_READ_TIMEOUT) * 1_000 });
    if (destination.code !== 0) return killedAtBound(destination)
      ? { ok: false, error: `${step}: git remote read timed out after ${REMOTE_READ_TIMEOUT}` } : failure(step, destination);
    const base = await exec("git", ["ls-remote", "--heads", baseRemote, baseRef], pipeline.worktreeDir, undefined,
      { timeoutMs: parseInt(REMOTE_READ_TIMEOUT) * 1_000 });
    if (base.code !== 0) return killedAtBound(base)
      ? { ok: false, error: `${step}: GitHub base repository read timed out after ${REMOTE_READ_TIMEOUT}` } : failure(step, base);
    const parse = (stdout: string, expectedRef: string): { ok: true; sha: string } | { ok: false; error: string } => {
      const rows = stdout.trim().split("\n").filter(Boolean);
      if (!rows.length) return { ok: true, sha: "" };
      if (rows.length !== 1) return { ok: false, error: `${step}: repository returned ambiguous branch tips` };
      const [sha, ref, extra] = rows[0]!.trim().split(/\s+/);
      return /^[0-9a-f]{40}$/i.test(sha) && ref === expectedRef && !extra
        ? { ok: true, sha } : { ok: false, error: `${step}: repository did not return an exact branch tip` };
    };
    const destinationTip = parse(destination.stdout, branchRef);
    if (!destinationTip.ok) return destinationTip;
    const baseTip = parse(base.stdout, baseRef);
    if (!baseTip.ok) return baseTip;
    return { ok: true, sha: destinationTip.sha, baseSha: baseTip.sha };
  }
  const result = (await exec(
    "git",
    ["ls-remote", "--heads", remote, branchRef, ...(baseRef && baseRef !== branchRef ? [baseRef] : [])],
    pipeline.worktreeDir, undefined, { timeoutMs: parseInt(REMOTE_READ_TIMEOUT) * 1_000 },
  ));
  if (result.code === 0) {
    if (!baseRef) return { ok: true, sha: result.stdout.trim().split(/\s+/)[0] ?? "" };
    const refs = new Map<string, string>();
    for (const row of result.stdout.trim().split("\n").filter(Boolean)) {
      const [sha, ref, extra] = row.trim().split(/\s+/);
      if (!/^[0-9a-f]{40}$/i.test(sha) || extra || (ref !== branchRef && ref !== baseRef) || refs.has(ref)) {
        return { ok: false, error: `${step}: the remote did not return exact branch tips` };
      }
      refs.set(ref, sha);
    }
    return { ok: true, sha: refs.get(branchRef) ?? "", baseSha: refs.get(baseRef) ?? "" };
  }
  if (killedAtBound(result)) {
    return { ok: false, error: `${step}: git remote read timed out after ${REMOTE_READ_TIMEOUT}` };
  }
  return failure(step, result);
}

export interface PipelinePublishRequest {
  /** The immutable revision the pipeline accepted. This exact object is what
      gets pushed and what the publication is revalidated against. */
  acceptedSha: string;
  /** What the caller last recorded as published; a match short-circuits the
      whole probe. */
  publishedSha?: string | null;
  /** Same observation clock as the controller; defaults to the wall clock. */
  now?: () => string;
}

/** Acquire a kernel lock on the parent's open file description BEFORE any
    publisher child exists. Descriptor 3 is inherited explicitly by each Git
    child, so parent death cannot open a pre-lock launch window. */
export function assertInheritedPipelineLockSupport(platform: NodeJS.Platform = process.platform): void {
  if (platform === "win32") throw new Error("Pipeline Git requires inherited kernel locks; run Delegatus under WSL 2 on Windows");
}

export async function acquirePublicationFileLock(lock: string): Promise<number | null> {
  assertInheritedPipelineLockSupport();
  let descriptor: number;
  try { descriptor = fs.openSync(lock, "a", 0o600); }
  catch (error) { throw new Error(`Pipeline publication lock could not be opened: ${(error as NodeJS.ErrnoException).code ?? "unknown error"}`); }
  try {
    const held = tryLockFenceExclusive({ fd: descriptor, filename: lock });
    if (held) {
      // POSIX locks follow the inherited open file description. Closing the
      // parent's descriptor leaves any still-owned child holding the fence.
      return descriptor;
    }
  } catch {
    fs.closeSync(descriptor);
    throw new Error("Pipeline kernel locking is unavailable in this runtime");
  }
  fs.closeSync(descriptor);
  return null;
}

export function releasePublicationFileLock(descriptor: number): void {
  fs.closeSync(descriptor);
}

function publicationLockIdentity(descriptor: number): string {
  const stat = fs.fstatSync(descriptor);
  return `${stat.dev}:${stat.ino}`;
}

async function withPublicationFileLock<T>(lock: string, operation: () => Promise<T>, expectedIdentity: string): Promise<{ locked: true; value: T } | { locked: false }> {
  const descriptor = await acquirePublicationFileLock(lock);
  if (descriptor === null) return { locked: false };
  try {
    if (publicationLockIdentity(descriptor) !== expectedIdentity) return { locked: false };
    return { locked: true, value: await operation() };
  }
  finally { releasePublicationFileLock(descriptor); }
}

export function pipelinePublicationFence(pipeline: Pipeline): string {
  const attempt = pipeline.runs.find((run) => run.stageId === pipeline.cursor?.stageId)?.attempts.at(-1);
  const delivery = pipeline.delivery;
  return crypto.createHash("sha256").update(JSON.stringify({ state: pipeline.state, closed: pipeline.closedAt, hidden: pipeline.hiddenAt,
    control: pipeline.controlGeneration,
    retryGate: pipeline.publicationRetryGate, origin: delivery?.operation?.origin,
    cursor: pipeline.cursor, stages: pipeline.stages, head: pipeline.lastPassedCommit,
    branch: pipeline.branch, worktree: pipeline.worktreeDir,
    attempt: attempt ? { n: attempt.n, state: attempt.state, launch: attempt.launchId, conversation: attempt.conversationId } : null,
    delivery: delivery ? { target: delivery.target, epoch: delivery.epoch, owner: delivery.ownerId,
      active: delivery.active, disposition: delivery.disposition, publish: delivery.publish, operation: delivery.operation?.id, app403Deadline: delivery.operation?.app403Deadline } : null })).digest("hex");
}

/**
 * Publishes the accepted pipeline revision so the review layer can fence on the
 * exact revision it reviews. The orchestrator owns this step: a builder that
 * commits a usable head without pushing it must still hand off
 * deterministically, and every review round fences on `origin/<branch>`
 * (captureReviewHead), so a branch nobody published strands the handoff.
 *
 * The accepted SHA is an input, never re-derived here, and the push source is
 * that immutable object rather than `refs/heads/<branch>`. A branch ref is a
 * moving target: between capturing the head and running the push, a concurrent
 * stage can advance it, and pushing the ref would publish a commit the pipeline
 * never accepted — leaving review fenced on a different target than the one
 * that passed. Pushing `<sha>:refs/heads/<branch>` makes that unrepresentable,
 * and the fast-forward and confirmation checks compare against the same
 * immutable SHA, so a mid-flight advance can only fail the publication, never
 * redirect it.
 *
 * A repo with no `origin` reports `unavailable` — there is nothing to publish
 * to, which is a different fact from a failed publication and never a stall on
 * its own.
 */
const PUBLICATION_INSTALL_SUBJECT = "publication install";

export async function publishPipelineBranch(pipeline: Pipeline, exec: ExecPort, request: PipelinePublishRequest): Promise<PipelinePublishResult> {
  const now = request.now ?? (() => new Date().toISOString());
  const expiredFailure = (deadline: string): PipelinePublicationFailure => ({ step: "publishing the pipeline branch", code: 1, signal: null,
    durationMs: 0, outputTail: APP_PUSH_WINDOW_ENDED_REASON, retryableApp403: true, observedAt: new Date(Date.parse(deadline) - APP_PUSH_RETRY_WINDOW_MS).toISOString() });
  const proactiveError = proactivePipelineExecutionError(pipeline);
  if (proactiveError) return { ok: false, error: proactiveError };
  const operationId = crypto.randomUUID();
  const lock = path.join(pipelineArtifactsDir(pipeline.id), "publication.lock");
  let gateLockDirectory: string | undefined;
  let descriptor: number | null;
  try {
    gateLockDirectory = configuredGateLockDirectory(process.env.LLV_GATE_LOCK_DIR);
    fs.mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
    descriptor = await acquirePublicationFileLock(lock);
  } catch (error) {
    const result = { ok: false as const, error: error instanceof Error ? error.message : "Pipeline locking unavailable" };
    const queued = pipeline.delivery?.operation;
    if (queued?.state === "pending") await withDeliveryMutationAsync((tx) => {
      const current = tx.get(pipeline.id);
      const delivery = current?.delivery;
      if (!current || !delivery || delivery.epoch !== pipeline.delivery!.epoch
        || delivery.operation?.id !== queued.id || delivery.operation.state !== "pending"
        || delivery.operation.sha !== request.acceptedSha) return;
      // Nothing could execute before locking. Record that known refusal on
      // this admission without replacing a newer reservation or lane detail.
      delivery.operation = { ...delivery.operation, state: "settled", result };
      settlePublicationGate(current, result);
      if (!settleContinuationDetail(current, request.acceptedSha, result)
        && current.stateDetail === PUBLICATION_PENDING_DETAIL) current.stateDetail = result.error;
      deliveryJournal(current, "recovery", `publication refused before execution: ${result.error}`);
      tx.put(current);
    });
    return result;
  }
  if (descriptor === null) {
    const current = findPipelineRecord(pipeline.id);
    const error = deliveryOwnerError(current ?? pipeline, current);
    if (error) return { ok: false, error };
    if (pipeline.delivery?.epoch !== current?.delivery?.epoch) return { ok: false, error: "publication owner or epoch changed" };
    if (current?.delivery?.operation?.state === "running") return pipelinePublicationInFlight(current);
    return { ok: false, error: `publisher ${pipeline.delivery?.ownerId ?? pipeline.id} is still in flight or kernel locking is unavailable` };
  }
  const lockIdentity = publicationLockIdentity(descriptor);
  let descriptorOpen = true;
  let reserved = false;
  let runDescriptor: number | undefined;
  const runLock = path.join(path.dirname(lock), `publication-${operationId}.lock`);
  let watch: ReturnType<typeof setInterval> | undefined;
  try {
    const reservation = await withDeliveryMutationAsync((tx) => {
      const current = tx.get(pipeline.id);
      const owner = current?.delivery ? tx.pipelineLookup({ ...current.delivery.target, active: true }) : null;
      const error = deliveryOwnerError(current ?? pipeline, owner);
      if (error || !current?.delivery) {
        if (current?.delivery) { deliveryJournal(current, "denied", error!); tx.put(current); }
        return { error: error ?? "delivery claim is missing" };
      }
      if (pipeline.delivery && pipeline.delivery.epoch !== current.delivery.epoch) return { error: "delivery epoch changed; reload the owner before publishing" };
      const previous = current.delivery.operation;
      if (pipeline.delivery?.operation?.state === "pending"
        && (previous?.id !== pipeline.delivery.operation.id || previous.state !== "pending")) {
        return { error: `publisher ${current.id} at epoch ${current.delivery.epoch} has a newer reservation; reload before publishing` };
      }
      if (previous?.state === "running") return { waiting: pipelinePublicationInFlight(current, true) };
      const pending = previous?.state === "pending" ? previous : undefined;
      const origin = pending?.origin ?? automaticPublication;
      if (pending && (pending.sha !== request.acceptedSha
        || current.publicationRetryGate?.after && pipeline.delivery?.operation?.id !== pending.id)) {
        return { error: "publication request does not match the pending reservation" };
      }
      if (!validRetry(current, request.acceptedSha, origin, pending?.id)) {
        if (pending) {
          const result = { ok: false as const, error: retryRequired };
          current.delivery.operation = { ...pending, state: "settled", result };
          settlePublicationGate(current, result);
          current.stateDetail = retryRequired;
          deliveryJournal(current, "denied", retryRequired);
          tx.put(current);
        }
        return { error: retryRequired };
      }
      if (previous?.state === "pending" && ((previous.fence && previous.fence !== pipelinePublicationFence(current))
        || (!previous.fence && current.state === "paused"))) {
        const error = "publication admission superseded before execution";
        current.delivery.operation = { ...previous, state: "settled", result: { ok: false, error, outcome: "superseded" } };
        settleContinuationDetail(current, previous.sha, { ok: false, error, outcome: "superseded" });
        deliveryJournal(current, "recovery", error); tx.put(current);
        return { error, superseded: true };
      }
      if (current.state === "closed" || current.closedAt || current.hiddenAt) {
        const error = "publication superseded by lane closure";
        if (previous?.state === "pending") current.delivery.operation = { ...previous, state: "settled", result: { ok: false, error, outcome: "superseded" } };
        deliveryJournal(current, "recovery", error); tx.put(current);
        return { error, superseded: true };
      }
      // Reservations written before the deadline field still carry the
      // automatic retry's attempt counter and per-head refusal observation.
      const retry = current.runs.find(run => run.stageId === current.cursor?.stageId)?.attempts.at(-1)?.publicationRetry;
      const since = current.publicationRecovery?.[request.acceptedSha]?.app403Since;
      const app403Deadline = previous?.app403Deadline ?? (previous?.state === "pending" && retry?.sha === request.acceptedSha
        && !retry.exhausted && since ? new Date(Date.parse(since) + APP_PUSH_RETRY_WINDOW_MS).toISOString() : undefined);
      // A later holder of publication.lock cannot supply this run's fence.
      // Children inherit both descriptors before doing any work.
      runDescriptor = fs.openSync(runLock, "wx", 0o600);
      if (!tryLockFenceExclusive({ fd: runDescriptor, filename: runLock })) throw new Error("publication run fence unavailable");
      const runIdentity = publicationLockIdentity(runDescriptor);
      current.delivery.operation = { id: operationId, origin, epoch: current.delivery.epoch, sha: request.acceptedSha,
        ...(previous?.state === "pending" ? { reservationId: previous.id, requestKey: previous.requestKey, app403Deadline, ...(previous.passedStage ? { passedStage: true } : {}) } : {}), state: "running",
      executor: { pid: process.pid, identity: procBackend.processIdentity(process.pid), lock, lockIdentity, runLock: { path: runLock, identity: runIdentity } } };
      deliveryJournal(current, "recovery", `publication ${operationId} via ${origin.source}; decision ${origin.decisionId ?? "none"}`,
        origin.source === "owner-action" && origin.actor.kind === "agent" ? origin.actor.conversationId : null);
      fs.futimesSync(descriptor, new Date(), new Date());
      tx.put(current);
      return { pipeline: current, operationId: current.delivery.operation.id };
    });
    if (reservation.waiting) return reservation.waiting;
    if (!reservation.pipeline) return { ok: false, error: reservation.error!, ...(reservation.superseded ? { outcome: "superseded" as const } : {}) };
    reserved = true;
    const pendingReservation = reservation.pipeline.delivery!.operation!.reservationId;
    const fence = pipelinePublicationFence(reservation.pipeline);
    const abort = new AbortController();
    let writeStarted = false;
    const matches = (current: Pipeline | null) => current !== null && pipelinePublicationFence(current) === fence;
    let authorityRevoked = false;
    let identityChanged = false;
    const revalidate = () => {
      const current = findPipelineRecord(pipeline.id);
      if (!matches(current)) { identityChanged = true; abort.abort(); }
      if (current && proactivePipelineExecutionError(current)) {
        authorityRevoked = true;
        // Revocation fences new work. An active push keeps its deadline and
        // ownership cancellation, and must finish before its receipt settles.
        if (!writeStarted) abort.abort();
      }
      return current;
    };
    const superseded = (): PipelinePublishResult => writeStarted
      ? { ok: true, sha: request.acceptedSha, remote: "unreachable", uncertain: true,
        detail: "publication superseded after a remote write began; reconcile its outcome" }
      : { ok: false, error: "publication superseded before a remote write" };
    let progressAt = performance.now();
    watch = setInterval(() => {
      revalidate();
      // A live controller can be waiting on a long repository hook. Keep its
      // lock progress fresh; a dead controller stops touching it immediately.
      if (!abort.signal.aborted && performance.now() - progressAt >= 1000) {
        try { fs.futimesSync(descriptor, new Date(), new Date()); progressAt = performance.now(); }
        catch { abort.abort(); }
      }
    }, 50);
    let failureEvidence: PipelinePublicationFailure | undefined;
    const showInstallHold = (reason: string | null, replaced: { detail: string | null } | null) => withDeliveryMutationAsync((tx) => {
      const current = tx.get(pipeline.id);
      if (!current || !matches(current)) return;
      if (reason) current.stateDetail = reason;
      else if (replaced && isCpuPressureDetail(current.stateDetail, PUBLICATION_INSTALL_SUBJECT)) current.stateDetail = replaced.detail;
      else return;
      tx.put(current);
    });
    const waitForPublicationInstall = async (): Promise<boolean> => {
      let shown: Promise<void> = Promise.resolve();
      let replaced: { detail: string | null } | null = null;
      const admitted = await waitForCpuPressure(machineCpuPressureGate(), { subject: PUBLICATION_INSTALL_SUBJECT, signal: abort.signal,
        pollMs: machineCpuPressurePollMs(), priority: instanceCpuPrioritySource(pipeline.taskIds),
        onReason: (reason) => {
          replaced ??= { detail: findPipelineRecord(pipeline.id)?.stateDetail ?? null };
          shown = shown.then(() => showInstallHold(reason, null));
        } });
      await shown;
      // The detail the hold replaced comes back: settlement reads it.
      if (replaced) await showInstallHold(null, replaced);
      return admitted && !abort.signal.aborted;
    };
    // Git and network work deliberately run after boundedPatch released its lease.
    // Each real Git child inherits this kernel lock. If the Viewer dies, the
    // lock stays held until that child is gone; takeover must prove it is free.
    const fencedExec: ExecPort = async (command, args, cwd, env, options) => {
      revalidate();
      if (abort.signal.aborted) return { code: null, stdout: "", stderr: "publication superseded" };
      // Only observations of the in-flight effect remain authorized. Never
      // let reconciliation open another write after proactive revocation.
      const remoteRead = command === "git" && args.length === 4
        && args[0] === "ls-remote" && args[1] === "--heads"
        && args[2] === (pipeline.delivery?.target.remote || "origin")
        && args[3] === (pipeline.delivery?.target.branch || `refs/heads/${pipeline.branch}`)
        && options?.timeoutMs === parseInt(REMOTE_READ_TIMEOUT) * 1_000;
      const diagnosticRead = command === "git" && (args[0] === "merge-base" || args[0] === "diff");
      if (authorityRevoked && !(writeStarted && (remoteRead || diagnosticRead))) {
        return { code: null, stdout: "", stderr: "publication authority revoked" };
      }
      fs.futimesSync(descriptor, new Date(), new Date());
      const usesBun = command === "bun" || command === process.execPath;
      const preparingDependencies = usesBun && args[0] === "install";
      const preparingChecks = isPublicationPreparationInvocation(command, args, process.cwd());
      // The push runs the repository's pre-push gates; both leave the
      // production service for a work scope. Its PID, group and the inherited
      // lock descriptor stay this command's.
      let launch = { command, args };
      if ((command === "git" && args[0] === "push") || preparingDependencies || preparingChecks) {
        try { launch = wrapWorkCommand(command, args, { label: preparingDependencies ? "publish-install" : preparingChecks ? "publish-checks" : "publish-push" }); }
        catch (error) {
          if (!(error instanceof CpuContainmentUnavailable)) throw error;
          failureEvidence = { step: preparingDependencies ? "preparing publication dependencies" : "publishing the pipeline branch",
            code: 1, signal: null, durationMs: 0, outputTail: error.message };
          return { code: 1, stdout: "", stderr: error.message };
        }
      }
      // Preparing dependencies is heavy work that starts only when CPU
      // pressure allows; the push is held by nothing, its gates take slots
      // through gate-slot.sh. The lane shows the reason while it waits, and a
      // close or takeover aborts the wait before any child exists.
      if (preparingDependencies && !await waitForPublicationInstall()) return { code: null, stdout: "", stderr: "publication superseded" };
      revalidate();
      if (abort.signal.aborted) return { code: null, stdout: "", stderr: "publication superseded" };
      // Re-read time after dependency admission and all preceding Git awaits.
      // A queued automatic retry cannot acquire a fresh window on restart.
      const deadline = reservation.pipeline.delivery!.operation!.app403Deadline;
      if (!writeStarted && deadline && Date.parse(now()) >= Date.parse(deadline)) {
        failureEvidence = expiredFailure(deadline);
        return { code: 1, stdout: "", stderr: APP_PUSH_WINDOW_ENDED_REASON };
      }
      const started = performance.now();
      // The exec port supplies the command's pool with the rest of its
      // environment; pinning the Viewer's own value over it would move the
      // preparer's nested gates into another pool, or into the machine's.
      // The ledger and the launch record follow the same resolution.
      const commandEnv = { ...process.env, LLV_GATE_LOCK_DIR: gateLockDirectory, ...env };
      const budget = cpuWaitBudget(commandEnv);
      const execution = { deadline: new Date(Date.now() + (options?.timeoutMs ?? 60_000)).toISOString(), waitRoot: budget.directory };
      let executed: ExecResult;
      const preparerLaunch: { stamp?: PublicationPreparerStamp } = {};
      try {
        await withDeliveryMutationAsync(tx => {
          const current = tx.get(pipeline.id);
          if (current && matches(current) && current.delivery?.operation?.executor) {
            current.delivery.operation.executor.command = execution;
            tx.put(current);
          }
        });
        // Recording the deadline yielded: recheck ownership at the effect.
        const live = revalidate();
        if (abort.signal.aborted) return { code: null, stdout: "", stderr: "publication superseded" };
        if (!writeStarted && deadline && Date.parse(now()) >= Date.parse(deadline)) {
          failureEvidence = expiredFailure(deadline);
          return { code: 1, stdout: "", stderr: APP_PUSH_WINDOW_ENDED_REASON };
        }
        if (command === "git" && args[0] === "push") {
          if (!live || !validRetry(live, request.acceptedSha, live.delivery?.operation?.origin, pendingReservation)) {
            return { code: 1, stdout: "", stderr: retryRequired };
          }
          if (env?.LLV_GATE_PUBLICATION_POLICY === "github-ci" && !githubCiDecidesSetting(pipeline.project).enabled) {
            return { code: 1, stdout: "", stderr: "project publication policy changed before transport; retry publication" };
          }
          writeStarted = true;
        }
        // The machine's CPU queue tells a preparer's cleanup runner from a
        // legacy holder by this record, whatever the checkout's gate bytes.
        // Only the process spawned here carries the launch's secret in its
        // exec environment; the record holds its digest.
        const proof = preparingChecks ? { [PUBLICATION_LAUNCH_PROOF_ENV]: newPublicationLaunchProof() } : {};
        const preparer = preparingChecks ? { onSpawn: (pid: number) => {
          preparerLaunch.stamp = stampPublicationPreparer(pid, env?.LLV_GATE_PUBLICATION_ID, { ...commandEnv, ...proof });
        } } : {};
        executed = await exec(launch.command, launch.args, cwd, pipelineLiteralGitEnv({ ...env, ...proof,
          LLV_CPU_WAIT_ROOTS: budget.env.LLV_CPU_WAIT_ROOTS, LLV_CPU_WAIT_CONFIRM_ROOT: budget.directory, ...cpuPriorityEnv(instanceCpuPrioritySource(pipeline.taskIds)) }), { ...options, ...preparer, signal: abort.signal, inheritFd: descriptor, additionalInheritedFds: [...options?.additionalInheritedFds ?? [], runDescriptor!] });
      } finally {
        await preparerLaunch.stamp?.release();
        try { await withDeliveryMutationAsync(tx => {
          const current = tx.get(pipeline.id);
          const executor = current?.delivery?.operation?.executor;
          if (current?.delivery?.operation?.id === reservation.operationId && executor?.command?.waitRoot === execution.waitRoot) {
            delete executor.command;
            tx.put(current);
          }
        }); } finally { budget.close(); }
      }
      if (executed.code !== 0 && ((command === "git" && args[0] === "push") || preparingDependencies || preparingChecks)) {
        // Redaction may discard a stream containing decisive refusal evidence.
        // Only the classification survives; raw bytes are never persisted.
        const rawOutput = `${executed.stdout}\n${executed.stderr}`;
        const classifiedDeadline = preparingDependencies ? null : publicationDeadlineKind(rawOutput);
        const deadlineKind = classifiedDeadline === "memory" && (!preparingChecks || executed.code !== 75) ? null : classifiedDeadline;
        const rawPhase = preparingDependencies ? null : publicationFailurePhase({ outputTail: rawOutput });
        const privacyConfigurationFault = rawPhase === "privacy" && publicationPrivacyConfigurationFault(rawOutput)
          && !rawOutput.split("\n").some(line => !publicationPrivacyRefusal(line) && decisiveRefusal(line.trim()));
        const dependencyFailure = preparingDependencies || publicationFrozenInstallFailure(rawOutput);
        // Redact the whole output before taking its tail; clipping first can
        // remove the prefix that identifies a secret to the shared redactor.
        const output = dependencyFailure ? dependencyInstallFailure(executed) : redactPublicationOutput(executed.stdout, executed.stderr);
        const timedOut = executed.code === null ? /^command timed out after (\d+)ms/.exec(executed.stderr) : null;
        const hookStop = preparingDependencies ? null
          : hookBudgetStop(dependencyFailure ? redactPublicationOutput(executed.stdout, executed.stderr) : output);
        const place = dependencyFailure ? null : await keepPublicationRefusal(pipeline.id, { id: reservation.operationId, sha: request.acceptedSha }, output);
        const outputTail = publicationRecordText(output, { privacy: rawPhase === "privacy", place });
        const headRefused = rawPhase === "privacy" && publicationPrivacyCommitContent(rawOutput, request.acceptedSha);
        let refusedParent: string | undefined;
        if (rawPhase === "privacy" && !headRefused && rawOutput.includes("commit_content:")) {
          // Resolve the scanner's short id only against the literal parent of
          // this immutable push, before the diagnostic tail is clipped.
          const parents = await fencedExec("git", ["show", "-s", "--no-show-signature", "--no-notes", "--format=%P",
            request.acceptedSha, "--"], cwd, pipelineLiteralGitEnv(), { timeoutMs: 5_000 });
          if (parents.code === 0 && publicationPrivacyCommitContent(rawOutput, parents.stdout.trim())) refusedParent = parents.stdout.trim();
        }
        failureEvidence = { step: dependencyFailure ? "preparing publication dependencies" : "publishing the pipeline branch",
          code: executed.code, signal: executed.signal ?? null,
          durationMs: Math.max(0, Math.round(performance.now() - started)), outputTail,
          retryableDeadline: deadlineKind !== null,
          ...(deadlineKind === "admission" ? { admissionDeadline: true } : {}),
          ...(deadlineKind === "memory" ? { memoryAdmissionDeferred: true } : {}),
          ...(privacyConfigurationFault ? { privacyConfigurationFault: true } : {}),
          ...(headRefused ? { privacyCommitContentRefused: true } : {}),
          ...(refusedParent ? { privacyRefusedParent: refusedParent } : {}),
          ...(!preparingDependencies && rawPhase !== "privacy" && publicationApp403(output) ? { retryableApp403: true, observedAt: now() } : {}),
          ...(timedOut ? { timedOutMs: Number(timedOut[1]) } : {}), ...(hookStop ? { hookBudgetMs: hookStop.ms, hookStoppedCheck: hookStop.check } : {}) };
      }
      return executed;
    };
    let result: PipelinePublishResult;
    try {
      result = (await executePipelinePublication(reservation.pipeline, fencedExec, abort.signal, { acceptedSha: request.acceptedSha,
        publishedSha: request.publishedSha === reservation.pipeline.publishedCommit ? request.publishedSha : null }, gateLockDirectory));
      // A refusal of a head that changes nothing cannot be the stage's doing.
      if (failureEvidence && !result.ok) {
        const changed = await publicationChangedPaths(reservation.pipeline, request.acceptedSha, fencedExec);
        if (changed !== null) failureEvidence = { ...failureEvidence, changedFiles: changed.length };
        if (changed === null || changed.some(file => /^scripts\/(?:privacy-|generate-privacy-)/.test(file))) delete failureEvidence.privacyConfigurationFault;
      }
    }
    catch (error) { result = writeStarted
      ? { ok: true, sha: request.acceptedSha, remote: "unreachable", detail: `publication outcome uncertain: ${String(error)}`, uncertain: true }
      : { ok: false, error: `publication failed before a remote write: ${String(error)}` }; }
    revalidate();
    // Revocation fences the next effect; it cannot erase a confirmed remote
    // receipt for the operation that was already in flight.
    if (abort.signal.aborted && !(authorityRevoked && !identityChanged && result.ok && result.remote === "published")) result = superseded();
    if (!result.ok) result = { ...result, error: redactBounded(redactPublicationText(result.error), 4500) };
    else if (result.remote === "unreachable") result = { ...result, detail: redactBounded(redactPublicationText(result.detail), 4500) };
    if (failureEvidence && (!result.ok || result.remote === "unreachable")) {
      const detail = publicationFailureDetail(failureEvidence);
      result = result.ok ? { ...result, failure: failureEvidence, detail }
        : { ...result, failure: failureEvidence, error: result.error.startsWith("stage environment:") ? result.error
          : publicationEnvironmentFailure({ error: "", failure: failureEvidence }) ? publicationFailureCause(failureEvidence) : detail };
      // A hook that stopped at its budget judged nothing: retried like a push
      // its time limit killed, never parked as the stage's own refusal.
      if (!result.ok && failureEvidence.hookBudgetMs && failureEvidence.retryableDeadline) result = { ...result, outcome: "not-landed" };
      if (!result.ok && (failureEvidence.privacyConfigurationFault || failureEvidence.memoryAdmissionDeferred)) result = { ...result, outcome: "not-landed" };
    }
    clearInterval(watch); watch = undefined;
    // Retain the actual child outcome before trying the kernel fence again.
    // Another inherited holder can delay settlement without erasing evidence.
    await withDeliveryMutationAsync((tx) => {
      const current = tx.get(pipeline.id);
      if (current?.delivery?.operation?.id === reservation.operationId
        && current.delivery.epoch === reservation.pipeline.delivery!.epoch && current.delivery.operation.executor) {
        current.delivery.operation.executor.result = result;
        current.delivery.operation.executor.finished = true;
        tx.put(current);
      }
    });
    releasePublicationFileLock(descriptor);
    descriptorOpen = false;
    fs.closeSync(runDescriptor!);
    runDescriptor = undefined;
    // Reacquisition proves that no orphan child retained the inherited lock.
    const completed = await withPublicationFileLock(lock, () => withDeliveryMutationAsync<PipelinePublishResult>((tx) => {
      const current = tx.get(pipeline.id);
      const delivery = current?.delivery;
      if (!current || !delivery || delivery.operation?.id !== reservation.operationId
        || delivery.epoch !== reservation.pipeline.delivery!.epoch) return { ok: false, error: "publication reservation changed; reconcile the remote before retrying" };
      if (!matches(current)) result = superseded();
      // A lost reply after push must keep fencing takeover.
      if (delivery.operation.executor) delivery.operation.executor.finished = true;
      if (result.ok && result.remote === "unreachable" && result.uncertain) {
        deliveryJournal(current, "recovery", result.detail);
        tx.put(current); return result;
      }
      delivery.operation = { ...delivery.operation, state: "settled", result };
      const awaitingPass = delivery.operation.passedStage && current.cursor?.state === "committing"
        && current.runs.find((run) => run.stageId === current.cursor?.stageId)?.attempts.at(-1)?.verdict?.status === "pass";
      if (!settleContinuationDetail(current, delivery.operation.sha, result)
        && matches(current) && (current.stateDetail === PUBLICATION_PENDING_DETAIL || awaitingPass)) current.stateDetail = result.ok
        ? result.remote === "published" ? null : "publication checked; remote is unavailable"
        : result.error;
      settlePublicationGate(current, result);
      const timing = publicationPhaseDetail(result.phaseTimings);
      deliveryJournal(current, "recovery", `${result.ok ? `publication verified: ${result.remote}` : `publication refused: ${result.error}`}${timing}`);
      if (result.ok && result.remote === "published") current.publishedCommit = result.sha;
      tx.put(current);
      return result;
    }), lockIdentity);
    if (completed.locked) { fs.rmSync(runLock, { force: true }); return completed.value; }
    await withDeliveryMutationAsync((tx) => {
      const current = tx.get(pipeline.id);
      if (current?.delivery?.operation?.id === reservation.operationId && current.delivery.operation.executor) {
        current.delivery.operation.executor.finished = true;
        tx.put(current);
      }
    });
    return { ok: true, sha: request.acceptedSha, remote: "unreachable", uncertain: true,
      detail: "publisher child quiescence could not be established; the reservation remains in flight" };
  } catch (error) {
    // After reservation, even a store lease refusal cannot prove non-execution.
    if (!reserved) throw error;
    return { ok: true, sha: request.acceptedSha, remote: "unreachable", uncertain: true,
      detail: redactBounded(redactPublicationText(`publication settlement is unconfirmed; reconcile the reserved operation: ${String(error)}`), 4500) };
  } finally { if (watch) clearInterval(watch); if (descriptorOpen) releasePublicationFileLock(descriptor); if (runDescriptor !== undefined) { fs.closeSync(runDescriptor); if (!reserved) fs.rmSync(runLock, { force: true }); } }
}

/** Explicit recovery reads the remote only after proving the previous executor
    and all its fenced Git children can no longer write. No age-based election. */
export async function reconcilePipelinePublication(id: string, expectedEpoch: number, exec: ExecPort, conversationId: string | null): Promise<string | null> {
  return withViewerOperation("pipelines.publication-recovery", () => reconcilePublication(id, expectedEpoch, exec, conversationId));
}

async function reconcilePublication(id: string, expectedEpoch: number, exec: ExecPort, conversationId: string | null): Promise<string | null> {
  const pipeline = findPipelineRecord(id);
  const operation = pipeline?.delivery?.operation;
  if (!pipeline?.delivery || pipeline.delivery.epoch !== expectedEpoch) return "publication owner or epoch changed";
  if (operation?.state !== "running") return null;
  const executor = operation.executor;
  if (!executor?.lockIdentity) return "publisher quiescence is unknown; no executor lock identity was recorded";
  // The start token identifies the Viewer generation, including PID reuse.
  // Its children can outlive it, so only the inherited kernel fence below
  // proves quiescence. Conversely, a free fence permits settlement even when
  // a live Viewer failed to persist its finished marker.
  const generationRunning = !executor.finished && executor.identity
    && procBackend.processIdentity(executor.pid) === executor.identity
    && !(procBackend.name === "linux" && procBackend.processExited(executor.pid));
  // The parent takes this lock before recording the operation and holds it
  // through its final Git command. A departed generation's children can still
  // inherit it, so its process identity alone never authorizes replacement.
  const reconciled = await withPublicationFileLock(executor.lock, async () => {
    const remote = (await readRemotePipelineBranch(pipeline, exec, "reconciling the interrupted publisher"));
    if (!remote.ok) return redactBounded(redactPublicationText(remote.error), 4500);
    return withDeliveryMutationAsync((tx) => {
      const current = tx.get(id);
      if (!current?.delivery || current.delivery.epoch !== expectedEpoch || current.delivery.operation?.id !== operation.id
        || current.delivery.operation.state !== "running" || current.delivery.operation.epoch !== expectedEpoch
        || current.delivery.operation.sha !== operation.sha
        || current.delivery.operation.executor?.pid !== executor.pid
        || current.delivery.operation.executor.identity !== executor.identity
        || current.delivery.operation.executor.lock !== executor.lock
        || current.delivery.operation.executor.lockIdentity !== executor.lockIdentity) return "publication changed while reconciling";
      // The publisher can persist its outcome between the initial record read
      // and quiescence. Use the fenced transaction's latest durable evidence.
      const retained = current.delivery.operation.executor?.result;
      const failure = retained?.failure ? { ...retained.failure,
        outputTail: publicationRecordText(redactPublicationText(retained.failure.outputTail)) } : undefined;
      const phaseTimings = retained?.phaseTimings;
      const result: PipelinePublishResult = remote.sha === operation.sha
        ? { ok: true, sha: operation.sha, remote: "published", ...(phaseTimings ? { phaseTimings } : {}) }
        : retained
          ? { ok: false, error: failure ? publicationFailureDetail(failure)
            : retained.ok ? "publication did not leave its accepted head on the remote; the executor completed without confirmation"
              : redactBounded(redactPublicationText(retained.error), 4500),
            ...(failure ? { failure } : {}), ...(!retained.ok && retained.outcome ? { outcome: retained.outcome } : {}),
            ...(phaseTimings ? { phaseTimings } : {}) }
          : { ok: false, error: "interrupted publication did not leave its accepted head on the remote" };
      if (!result.ok && (!retained || (retained.ok && retained.uncertain))) result.outcome = "not-landed";
      const attempt = current.runs.find((run) => run.stageId === current.cursor?.stageId)?.attempts.at(-1);
      const publicationPark = current.stateDetail?.startsWith("publishing the passed stage:") === true
        || current.stateDetail?.startsWith("the worktree moved ") === true
        || current.stateDetail?.startsWith("the accepted head cannot be verified before completion:") === true
        || current.stateDetail === "interrupted publication did not leave its accepted head on the remote";
      // Older engines parked the accepted attempt itself. Preserve its pass
      // before replacing the legacy display prefix, and upgrade the operation
      // so subsequent recovery uses durable identity rather than diagnostics.
      if (current.state === "needs_decision" && publicationPark && current.cursor?.state === "committing"
        && current.lastPassedCommit === operation.sha && current.delivery.ownerId === id
        && !deliveryOwnerError(current, tx.pipelineLookup({ ...current.delivery.target, active: true }))
        && (current.delivery.operation.passedStage === true || (current.delivery.operation.passedStage === undefined
          && current.stateDetail?.startsWith("publishing the passed stage:") === true))
        && (attempt?.state === "needs_decision" || attempt?.state === "passed") && attempt.verdict?.status === "pass") {
        attempt.state = "passed";
        current.delivery.operation.passedStage = true;
      }
      current.delivery.operation = { ...current.delivery.operation, state: "settled", result };
      if (result.ok) current.publishedCommit = operation.sha;
      const continuation = settleContinuationDetail(current, operation.sha, result);
      if (!continuation && result.ok && current.stateDetail === PUBLICATION_PENDING_DETAIL) current.stateDetail = null;
      else if (!continuation && !result.ok && (current.state === "running" || (current.state === "needs_decision" && publicationPark)) && current.cursor?.state === "committing"
        && current.lastPassedCommit === operation.sha) current.stateDetail = result.error;
      settlePublicationGate(current, result);
      const timing = publicationPhaseDetail(result.phaseTimings);
      deliveryJournal(current, "recovery", `publisher quiescent; remote reconciled${timing}`, conversationId);
      tx.put(current);
      return null;
    });
  }, executor.lockIdentity);
  return reconciled.locked ? reconciled.value : generationRunning
    ? "the recorded publisher generation is still in flight"
    : "publisher child is still in flight or its lock could not be checked";
}

function publicationPhaseDetail(timing: PipelinePublishResult["phaseTimings"]): string {
  if (!timing) return "";
  const peak = timing.peakRssBytes === undefined ? "" : ` peak RSS=${timing.peakRssBytes}B`;
  return `; phases preparation=${timing.preparationMs}ms checks=${timing.checksMs}ms transport=${timing.transportMs}ms${peak}`;
}

/** The tip of the remote's default branch when it is another branch than the
    lane base, read exactly and time-bounded; "" when it is the lane base, or
    when the read fails or is not exact, which leaves the identity range as it
    was. */
async function readRemoteDefaultTip(pipeline: Pipeline, exec: ExecPort, remote: string, base: string): Promise<string> {
  const read = await exec("git", ["ls-remote", "--symref", remote, "HEAD"], pipeline.worktreeDir, undefined,
    { timeoutMs: parseInt(REMOTE_READ_TIMEOUT) * 1_000 });
  if (read.code !== 0) return "";
  const lines = read.stdout.trim().split("\n");
  const branch = /^ref: refs\/heads\/(\S+)\tHEAD$/.exec(lines[0] ?? "");
  const tip = /^([0-9a-f]{40})\tHEAD$/.exec(lines[1] ?? "");
  return lines.length === 2 && branch && tip && branch[1] !== base ? tip[1] : "";
}

async function checkPublicationMailboxes(pipeline: Pipeline, acceptedSha: string, remoteSha: string,
  baseSha: string, baseRemote: string | undefined, exec: ExecPort, defaultTip = ""): Promise<string | null> {
  const cwd = pipeline.worktreeDir;
  if (!await resolveForgeCommitAccount({ forceRefresh: true })) return COMMIT_ACCOUNT_REFUSAL;
  const unreadable = "publication refused because new commit identities could not be verified (values withheld)";
  const git = withLiteralGitObjects(exec);
  // The publication probe reports the base alongside the destination. The
  // original lane base is already local. A moved remote base may need fetching.
  if (baseSha && baseSha !== pipeline.baseRef && baseSha !== remoteSha
    && (await git("git", ["cat-file", "-e", `${baseSha}^{commit}`], cwd)).code !== 0) {
    const remote = baseRemote || pipeline.delivery?.target.remote || "origin";
    const fetched = await git("git", ["fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", remote, baseSha], cwd,
      undefined, { timeoutMs: 10_000 });
    if (fetched.code !== 0) return unreadable;
  }
  // Commits on the default branch are already published there. A lane based
  // on a side branch brings them in when it merges that branch, and their
  // forge-composed squash identities are valid only at that merge boundary.
  // A tip that cannot be fetched stays out of the exclusion, so those commits
  // are checked as before.
  let publishedDefault = defaultTip;
  if (defaultTip && defaultTip !== pipeline.baseRef && defaultTip !== remoteSha && defaultTip !== baseSha
    && (await git("git", ["cat-file", "-e", `${defaultTip}^{commit}`], cwd)).code !== 0) {
    const remote = baseRemote || pipeline.delivery?.target.remote || "origin";
    const fetched = await git("git", ["fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", remote, defaultTip], cwd,
      undefined, { timeoutMs: 10_000 });
    if (fetched.code !== 0) publishedDefault = "";
  }
  const excluded = [...new Set([remoteSha, baseSha, publishedDefault].filter(Boolean))];
  const history = await git("git", ["log", "-z", "--no-use-mailmap", "--no-show-signature",
    "--format=%H%x00%P%x00%an%x00%ae%x00%cn%x00%ce", acceptedSha, "--not", ...excluded, "--"], cwd,
  undefined, { timeoutMs: 10_000 });
  if (history.code !== 0 || (history.stdout && !history.stdout.endsWith("\0"))) return unreadable;
  const fields = history.stdout.split("\0");
  fields.pop();
  if (fields.length % 6 !== 0) return unreadable;
  for (let i = 0; i < fields.length; i += 6) {
    const [sha, parents, author, authorEmail, committer, committerEmail] = fields.slice(i, i + 6);
    if (!/^[0-9a-f]{40}$/.test(sha) || !/^(?:[0-9a-f]{40}(?: [0-9a-f]{40})*)?$/.test(parents)) return unreadable;
    const count = parents ? parents.split(" ").length : 0;
    if (!admittedCommitMailbox(author, authorEmail, "author", count, false)) {
      return `publication refused for ${shortId(sha)} author identity. New commits require a noreply mailbox (values withheld)`;
    }
    if (!admittedCommitMailbox(committer, committerEmail, "committer", count, false)) {
      return `publication refused for ${shortId(sha)} committer identity. New commits require a noreply mailbox (values withheld)`;
    }
  }
  return null;
}

export const PUBLICATION_ROLE_MEMORY_WAIT_MS = 30_000;
export const PUBLICATION_ROLE_MEMORY_BUSY = "role memory stayed busy under another state writer, so the privacy gate could not read its learned-rule values; nothing was sent";
const PUBLICATION_ROLE_MEMORY_STEP = "reading role memory for the publication privacy gate";
let publicationRoleMemoryWaitMs = PUBLICATION_ROLE_MEMORY_WAIT_MS;
/** Tests shorten the bound; `undefined` restores the default. */
export function setPublicationRoleMemoryWaitMsForTests(ms: number | undefined): void {
  publicationRoleMemoryWaitMs = ms ?? PUBLICATION_ROLE_MEMORY_WAIT_MS;
}

/** The learned-rule values the privacy gate needs. Their read takes the state
    database's write lock without waiting (busy_timeout 0), so any other state
    writer refuses it at once. A busy refusal is retried off the loop
    within `waitMs`; one that outlasts it is a push that did not land, which
    the controller retries on its bounded publication backoff. Any other
    unreadable store stays a refusal that needs a person. */
async function readPublicationLessons(signal: AbortSignal, waitMs: number): Promise<
  { ok: true; env: ReturnType<typeof lessonPublicationEnv> } | { ok: false; refusal: PipelinePublishResult }> {
  const started = performance.now();
  let backoffMs = 50;
  for (;;) {
    try { return { ok: true, env: lessonPublicationEnv() }; } catch (error) {
      const message = error instanceof RoleMemoryRefusal ? error.message : "role memory could not be read for the publication privacy gate; nothing was published";
      const busy = error instanceof RoleMemoryRefusal && privacyFailureOf(error, "store-unreadable") === "store-busy";
      if (!busy) return { ok: false, refusal: { ok: false, error: message } };
      const remaining = waitMs - (performance.now() - started);
      if (remaining > 0 && !signal.aborted) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(done, Math.min(backoffMs, remaining));
          function done() { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }
          signal.addEventListener("abort", done, { once: true });
        });
        backoffMs = Math.min(1_000, backoffMs * 2);
        continue;
      }
      return { ok: false, refusal: { ok: false, error: message, outcome: "not-landed", failure: {
        step: PUBLICATION_ROLE_MEMORY_STEP, code: 75, signal: null, durationMs: Math.round(performance.now() - started),
        outputTail: PUBLICATION_ROLE_MEMORY_BUSY, roleMemoryBusy: true } } };
    }
  }
}

async function executePipelinePublication(pipeline: Pipeline, exec: ExecPort, signal: AbortSignal, request: PipelinePublishRequest,
  gateLockDirectory: string | undefined): Promise<PipelinePublishResult> {
  const acceptedSha = request.acceptedSha;
  if (!/^[0-9a-f]{40}$/i.test(acceptedSha)) {
    return { ok: false, error: `the accepted pipeline revision is not an exact commit SHA: ${shortId(acceptedSha || "absent")}` };
  }
  const excluded = Object.values(pipeline.publicationRecovery ?? {}).filter(record => record.privacyCommitContentRefused === true)
    .map(record => record.sha);
  if (excluded.length) {
    const history = await exec("git", ["rev-list", acceptedSha], pipeline.worktreeDir, pipelineLiteralGitEnv());
    if (history.code !== 0) return failure("checking the accepted history against refused privacy commits", history);
    const proposed = new Set(history.stdout.split(/\s+/).filter(Boolean));
    const refused = excluded.find(sha => proposed.has(sha));
    if (refused) return { ok: false, error: `publication refused: accepted history contains commit ${shortId(refused)} previously refused by the per-commit privacy check` };
  }
  const local = (await currentPipelineBranchHead(pipeline, exec));
  if (!local.ok) return local;
  /* The worktree must still hold the accepted revision when publication starts.
     A head that has moved on is not this publication's business to push. */
  if (local.sha !== acceptedSha) {
    return { ok: false, error: `the pipeline worktree is at ${shortId(local.sha)}, not the accepted revision ${shortId(acceptedSha)}; nothing was published` };
  }
  const capability = publicationPreparationVersion(pipeline.worktreeDir);
  if (capability === 2) return { ok: false, error: "publication capability 2 is retired; update the checkout to current main" };
  const hasCandidateGate = fs.existsSync(path.join(pipeline.worktreeDir, "scripts/local-gate.ts"));
  const preparation = hasCandidateGate ? capability : undefined;
  if (request.publishedSha && request.publishedSha === acceptedSha) return { ok: true, sha: acceptedSha, remote: "published" };

  const origin = pipeline.delivery
    ? { code: 0, stdout: pipeline.delivery.target.remote, stderr: "" }
    : (await exec("git", ["remote", "get-url", "origin"], pipeline.worktreeDir));
  if (origin.code !== 0 || !origin.stdout.trim()) return { ok: true, sha: acceptedSha, remote: "unavailable" };

  const base = pipeline.baseBranch || DEFAULT_PIPELINE_BASE_BRANCH;
  if (!validBaseBranch(base)) return { ok: false, error: INVALID_BASE_BRANCH };
  const target = pipeline.delivery?.target;
  const baseRepository = target?.prRepository;
  const isForkPullRequest = !!baseRepository && baseRepository.toLowerCase() !== target?.repository.toLowerCase();
  if (isForkPullRequest && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(baseRepository!)) {
    return { ok: false, error: "publication refused because the verified pull request base repository is invalid" };
  }
  const baseRemote = isForkPullRequest ? `https://github.com/${baseRepository}.git` : undefined;
  const probe = await readRemotePipelineBranch(pipeline, exec, "checking the remote pipeline branch", `refs/heads/${base}`, baseRemote);
  if (!probe.ok) return { ok: true, sha: acceptedSha, remote: "unreachable", detail: probe.error };
  const remoteSha = probe.sha;
  if (remoteSha === acceptedSha) return { ok: true, sha: acceptedSha, remote: "published" };
  if (remoteSha) {
    if (!/^[0-9a-f]{40}$/i.test(remoteSha)) return { ok: false, error: "the remote pipeline branch has no exact commit SHA" };
    /* A revision pushed from another checkout is not in this worktree's object
       database, and `merge-base` cannot reason about a commit it does not have
       — it fails outright, which would report a transient git error where the
       truth is a divergence. Fetch it first, and only when it is genuinely
       unknown, so an ordinary fast-forward still costs no extra round trip. */
    const known = (await exec("git", ["cat-file", "-e", `${remoteSha}^{commit}`], pipeline.worktreeDir));
    if (known.code !== 0) {
      const fetched = (await exec(
        "git",
        ["fetch", "--no-tags", pipeline.delivery?.target.remote || "origin", pipeline.delivery?.target.branch || `refs/heads/${pipeline.branch}`],
        pipeline.worktreeDir,
      ));
      if (fetched.code !== 0) return failure("fetching the remote pipeline branch", fetched);
    }
    /* Only a fast-forward is ever published. A remote revision the ACCEPTED
       revision does not contain is someone else's repair; overwriting it would
       discard work, so the pipeline parks and lets the operator choose. */
    const remoteIsAncestor = (await exec("git", ["merge-base", "--is-ancestor", remoteSha, acceptedSha], pipeline.worktreeDir));
    if (remoteIsAncestor.code === 1) {
      const localIsAncestor = await exec("git", ["merge-base", "--is-ancestor", acceptedSha, remoteSha], pipeline.worktreeDir);
      if (localIsAncestor.code === 0) return { ok: false, error: "the remote pipeline branch is ahead of the accepted head without a settled attempt proof; the producing stage must settle its proved push before review, or the additional work needs a fresh review; both tips are preserved" };
      if (localIsAncestor.code !== 1) return failure("comparing the remote-ahead pipeline revision", localIsAncestor);
      return { ok: false, error: "the local and remote pipeline branches diverged; fetch and merge the remote commits into this worktree, then retry publication; both tips are preserved" };
    }
    if (remoteIsAncestor.code !== 0) return failure("comparing local and remote pipeline revisions", remoteIsAncestor);
  }

  // The ordinary lane is based on the default branch, which the probe has
  // already read; only a lane on another base reads the remote's default.
  const defaultTip = base === DEFAULT_PIPELINE_BASE_BRANCH ? ""
    : await readRemoteDefaultTip(pipeline, exec, baseRemote || pipeline.delivery?.target.remote || "origin", base);
  const mailboxRefusal = await checkPublicationMailboxes(pipeline, acceptedSha, remoteSha, probe.baseSha ?? "", baseRemote, exec, defaultTip);
  if (mailboxRefusal) return { ok: false, error: mailboxRefusal };

  const imageRuntime = process.execPath === "/usr/local/bin/bun-container" ? process.execPath : undefined;
  const runtime = preparation === 3 ? imageRuntime ?? "bun" : "bun";
  const ciDecides = githubCiDecidesSetting(pipeline.project).enabled;
  // Read-only stages can pass without dependencies. Prepare a Bun worktree before
  // its full repository hook runs, keeping privacy and every other gate active.
  // Frozen installation cannot upgrade the accepted lockfile. The same bounded,
  // fenced executor retains setup failures and cancels them on supersession.
  // Verify even an existing installation: an interrupted install may have
  // left node_modules incomplete, or a merged lockfile may have moved on.
  if (!ciDecides && fs.existsSync(path.join(pipeline.worktreeDir, "package.json"))
    && ["bun.lock", "bun.lockb"].some((file) => fs.existsSync(path.join(pipeline.worktreeDir, file)))) {
    try {
      // The shared graph installer calls Bun through the same fenced executor.
      const dependencyExec: ExecPort = (command, args, cwd, env, options) =>
        exec(command === "bun" && args[0] === "install" ? runtime : command, args, cwd, env, options);
      if (!await prepareLockedDependencies(pipeline.worktreeDir, { exec: dependencyExec })) {
        await isolateWorktreeDependencies(pipeline);
        const installed = await exec(runtime, ["install", "--frozen-lockfile", WORKTREE_INSTALL_BACKEND], pipeline.worktreeDir, pipelinePublicationHookEnv(), { timeoutMs: 180_000 });
        if (installed.code !== 0) return { ok: false, error: dependencyInstallFailure(installed) };
      }
    } catch (error) { return { ok: false, error: dependencyEnvironmentError(error) }; }
    // Lifecycle scripts must not change the accepted head or tracked work.
    const prepared = await currentPipelineBranchHead(pipeline, exec);
    if (!prepared.ok) return prepared;
    if (prepared.sha !== acceptedSha) return { ok: false, error: "dependency preparation changed the accepted pipeline revision; nothing was published" };
  }
  // Full repository hooks exceed the generic command budget. Publication
  // remains finite and the ownership watcher can cancel it throughout.
  /* A push to a declared App repository goes out as the Delegatus GitHub App
     or is refused; any other push is the one it always was. The App's
     variables are spread over the hook environment, which removes the
     Viewer's own settings first. */
  const budget = await publicationBudget(pipeline, acceptedSha, exec);
  if (budget.recheck) {
    const current = await currentPipelineBranchHead(pipeline, exec);
    if (!current.ok) return current;
    if (current.sha !== acceptedSha) return { ok: false, error: "the pipeline revision changed while planning its publication budget; nothing was published" };
  }
  /* Role memory's stored lessons are known values for the publication privacy
     gate, which refuses a push that carries one. Memory that cannot be read
     cannot be checked, so nothing is pushed. */
  const lessonRead = await readPublicationLessons(signal, publicationRoleMemoryWaitMs);
  if (!lessonRead.ok) return lessonRead.refusal;
  const lessons = lessonRead.env;
  /* The hook is handed the moment it must be done by, a minute before this
     limit for git to send the pack, so it ends with its own verdict or with
     a named missing one instead of being killed (scripts/local-gate.ts). */
  // The repository's gate can finish before Git's authenticated discovery.
  // The subsequent native hook verifies this exact operation's consumed
  // inputs and scans fresh privacy data under a separate transport deadline.
  // The installed launcher takes precedence over gate-slot's image detection.
  // Keep its CPU helper and run it under the same Bun as the native hook.
  // The packaged Viewer runs from the runtime root. Next does not preserve
  // import.meta.dir here, and the image copies the gate into that root.
  const canonicalRoot = path.resolve(process.cwd());
  const canonicalGate = path.join(canonicalRoot, "scripts/local-gate.ts");
  const checkpoints = hasCandidateGate && supportsPublicationFeature(pipeline.worktreeDir, "publicationCheckpoints");
  // Older preparers save queue age only on hook expiry and can lose it on a writer lock timeout.
  const needsAdmissionUpgrade = hasCandidateGate && (preparation === 3 || ciDecides)
    && !supportsPublicationFeature(pipeline.worktreeDir, "publicationQueueRegistration");
  // A gate older than the test machine route runs its tests and builds on this
  // machine; the Viewer's own gate routes them (remote-gate-runner.md §8.16).
  const needsRunnerRoute = hasCandidateGate && !supportsPublicationFeature(pipeline.worktreeDir, "publicationRunnerRoute");
  const canonicalTools = hasCandidateGate && (!checkpoints || needsAdmissionUpgrade || needsRunnerRoute) && fs.existsSync(canonicalGate);
  if (ciDecides && (!hasCandidateGate || (!canonicalTools && (!preparation || needsAdmissionUpgrade)))) {
    return { ok: false, error: "GitHub CI publication requires a privacy gate with publication policy support" };
  }
  const canonicalRuntime = imageRuntime ?? (process.env.LLV_GATE_IMAGE_BUN === "bun-container" ? "bun-container" : "bun");
  const gateRuntime = canonicalTools ? canonicalRuntime : runtime;
  const forgeEnv = engineForgeWriteEnv();
  const pushEnv: Partial<NodeJS.ProcessEnv> = { ...pipelinePublicationHookEnv(), ...lessons, ...forgeEnv,
    ...installedGateAdmissionEnv({ ...process.env, ...forgeEnv }, gateRuntime === "bun" ? undefined : gateRuntime),
    // Only the new operation can supply a receipt to its hook.
    LLV_GATE_PUBLICATION_RECEIPT: undefined,
    LLV_GATE_PUBLICATION_PRIVACY_ADMITTED: undefined,
    LLV_GATE_PUBLICATION_POLICY: ciDecides ? "github-ci" : "full",
    // On a cold checkout Bun can resolve the privacy scanner's imports
    // from the publisher's installed tools without installing the project.
    ...(ciDecides ? { NODE_PATH: path.join(canonicalRoot, "node_modules") } : {}),
    // Older branches run their own hook scripts, so supply the gate's current
    // memory defaults here as well. Explicit caller settings remain authoritative.
    NODE_OPTIONS: process.env.NODE_OPTIONS ?? "--max-old-space-size=11264",
    LLV_GATE_MEM: process.env.LLV_GATE_MEM ?? "14G",
    LLV_GATE_LANE_ID: pipeline.id, LLV_GATE_PUSH_HEAD: acceptedSha, LLV_GATE_STATE_DIR: stateDir(),
    ...(pipeline.cursor?.stageId ? { LLV_GATE_STAGE_ID: pipeline.cursor.stageId } : {}),
    LLV_GATE_PUSH_DEADLINE: String(publicationHookDeadline(budget.ms, Date.now())) };
  let transportBudgetMs = Math.min(budget.ms, PUBLICATION_TRANSPORT_HOOK_MS + PUBLICATION_PACK_MARGIN_MS);
  const receiptFile = preparation || canonicalTools
    ? path.join(pipelineArtifactsDir(pipeline.id), `publication-checks-${pipeline.delivery!.operation!.id}.json`) : undefined;
  let phaseTimings: NonNullable<PipelinePublishResult["phaseTimings"]> = { preparationMs: 0, checksMs: 0, transportMs: 0 };
  let push: ExecResult;
  let privacySlot: PublicationPrivacySlot | undefined;
  try {
    if (receiptFile) {
      fs.mkdirSync(path.dirname(receiptFile), { recursive: true, mode: 0o700 });
      Object.assign(pushEnv, {
        LLV_GATE_PUBLICATION_RECEIPT: receiptFile,
        LLV_GATE_PUBLICATION_ID: pipeline.delivery!.operation!.id,
        LLV_GATE_PUBLICATION_EPOCH: String(pipeline.delivery!.epoch),
        LLV_GATE_PUBLICATION_FENCE: pipelinePublicationFence(pipeline),
        LLV_GATE_PUBLICATION_REF: pipeline.delivery!.target.branch,
        LLV_GATE_PUBLICATION_REMOTE_HEAD: remoteSha || "0".repeat(40),
      });
      if (canonicalTools) {
        pushEnv.LLV_GATE_CANONICAL_TOOLS = "1";
        if (path.basename(gateRuntime) === "bun-container") pushEnv.LLV_GATE_IMAGE_BUN = "bun-container";
        // Keep the ExecPort contract (`git push` is argv[0]) while selecting
        // the trusted hook for this command only. The hook clears these Git
        // selectors before launching any child check.
        if (!appendGitConfigOverride(pushEnv, "core.hooksPath", path.join(canonicalRoot, ".githooks"))) {
          return { ok: false, error: "Git credential configuration could not be preserved; nothing was published" };
        }
      }
      const checkStarted = performance.now();
      const checked = await exec(gateRuntime, [canonicalTools ? canonicalGate : "scripts/local-gate.ts", "pre-push", "--publication-prepare"], pipeline.worktreeDir, pushEnv, { timeoutMs: budget.ms });
      if (checked.code !== 0) return { ...failure("checking the publication before transport", checked), phaseTimings: { ...phaseTimings, preparationMs: Math.max(0, Math.round(performance.now() - checkStarted)) } };
      const elapsed = performance.now() - checkStarted;
      const preparationElapsed = Math.max(0, Math.round(elapsed));
      // Version 3 checkpoints run a fresh privacy check inside Git's transport,
      // so keep their deadline within the measured SSH receive-pack window.
      // Preparation has its own publication budget and cannot enlarge it.
      if (preparation !== 3 && (checkpoints || preparation === undefined)) {
        transportBudgetMs = Math.min(budget.ms, Math.max(PUBLICATION_TRANSPORT_MS,
          Math.ceil(2 * elapsed)) + PUBLICATION_PACK_MARGIN_MS);
      }
      // An older or failed gate cannot turn an exit code into a check receipt.
      const reservePrivacy = process.env.CI === undefined && supportsPublicationFeature(pipeline.worktreeDir, "publicationPrivacyAdmission")
        ? installedPrivacyAdmission() : undefined;
      const binding = publicationCheckBinding(pushEnv);
      // Claim preparation's single-use result while fresh. Only an admitted
      // operation issues a transport receipt, with its own 60-second lifetime.
      const checkReceipt = reservePrivacy ? consumePublicationCheckReceipt(receiptFile, binding) : readPublicationCheckReceipt(receiptFile, binding);
      if (reservePrivacy) {
        const queued = performance.now();
        try { privacySlot = await reservePrivacy({ ...process.env, LLV_GATE_LOCK_DIR: gateLockDirectory }, signal); }
        catch {
          signal.throwIfAborted();
          return { ok: false, outcome: "not-landed", error: PRIVACY_SLOT_UNAVAILABLE,
            failure: { step: "privacy admission before transport", code: 75, signal: null,
              durationMs: Math.round(performance.now() - queued), outputTail: PRIVACY_SLOT_UNAVAILABLE, retryableDeadline: true } };
        }
      }
      phaseTimings = { preparationMs: Math.max(0, preparationElapsed - (checkReceipt.checksMs ?? preparationElapsed)),
        checksMs: checkReceipt.checksMs ?? preparationElapsed, transportMs: 0,
        ...(checkReceipt.peakRssBytes === undefined ? {} : { peakRssBytes: checkReceipt.peakRssBytes }) };
      const current = await currentPipelineBranchHead(pipeline, exec);
      if (!current.ok) return current;
      if (current.sha !== acceptedSha) return { ok: false, error: "the accepted revision changed after publication checks; nothing was published" };
      if (privacySlot) {
        writePublicationCheckReceipt(receiptFile, binding, checkReceipt.inputs, checkReceipt.components, checkReceipt.checksMs,
          checkReceipt.peakRssBytes, checkReceipt.incompleteTestFiles);
        pushEnv.LLV_GATE_PUBLICATION_PRIVACY_ADMITTED = "1";
      }
      pushEnv.LLV_GATE_PUSH_DEADLINE = String(publicationHookDeadline(transportBudgetMs, Date.now()));
    }
    const transportStarted = performance.now();
    push = await exec("git", ["push", pipeline.delivery?.target.remote || "origin", `${acceptedSha}:${pipeline.delivery?.target.branch || `refs/heads/${pipeline.branch}`}`], pipeline.worktreeDir, pushEnv, { timeoutMs: receiptFile ? transportBudgetMs : budget.ms,
      ...(privacySlot ? { additionalInheritedFds: [privacySlot.fd] } : {}) });
    phaseTimings.transportMs = Math.max(0, Math.round(performance.now() - transportStarted));
  } finally {
    privacySlot?.release();
    if (receiptFile) {
      fs.rmSync(receiptFile, { force: true });
      fs.rmSync(`${receiptFile}.consuming`, { force: true });
    }
  }
  if (push.code === null) return { ok: true, sha: acceptedSha, remote: "unreachable", uncertain: true, detail: "remote write was interrupted; reconcile its outcome", phaseTimings };
  if (push.code !== 0) return { ...failure("publishing the pipeline branch", push), phaseTimings };
  const confirm = (await readRemotePipelineBranch(pipeline, exec, "confirming the published pipeline branch"));
  if (!confirm.ok) return { ok: true, sha: acceptedSha, remote: "unreachable", detail: confirm.error, uncertain: true, phaseTimings };
  const publishedHead = confirm.sha;
  if (publishedHead !== acceptedSha) {
    return { ok: false, error: `publishing the pipeline branch did not land: origin/${pipeline.branch} is ${shortId(publishedHead || "absent")}, expected ${shortId(acceptedSha)}`, phaseTimings };
  }
  return { ok: true, sha: acceptedSha, remote: "published", phaseTimings };
}

/**
 * Resolves the exact revision a retried reviewer will receive. A remote repair
 * fast-forwards the shared worktree; a local repair stays intact; divergence
 * parks for an operator and preserves both repair tips.
 */
export async function synchronizePipelineRetryHead(pipeline: Pipeline, exec: ExecPort): Promise<PipelineGitResult> {
  const local = (await currentPipelineBranchHead(pipeline, exec));
  if (!local.ok) return local;
  if (pipeline.delivery && !pipeline.delivery.target.remote) return local;

  const remoteProbe = (await exec("git", ["ls-remote", "--heads", pipeline.delivery?.target.remote || "origin", pipeline.delivery?.target.branch || `refs/heads/${pipeline.branch}`], pipeline.worktreeDir));
  if (remoteProbe.code !== 0) return failure("checking the remote pipeline branch", remoteProbe);
  if (!remoteProbe.stdout.trim()) return local;

  const fetch = (await exec(
    "git",
    ["fetch", "--no-tags", pipeline.delivery?.target.remote || "origin", pipeline.delivery?.target.branch || `refs/heads/${pipeline.branch}`],
    pipeline.worktreeDir,
  ));
  if (fetch.code !== 0) return failure("fetching the remote pipeline branch", fetch);
  const remoteSha = remoteProbe.stdout.trim().split(/\s+/)[0] ?? "";
  if (!/^[0-9a-f]{40}$/i.test(remoteSha)) return { ok: false, error: "resolving the remote pipeline branch: expected an exact commit SHA" };
  const present = (await exec("git", ["cat-file", "-e", `${remoteSha}^{commit}`], pipeline.worktreeDir));
  if (present.code !== 0) return { ok: false, error: "the remote pipeline branch moved during fetch; retry review at its current head" };
  if (remoteSha === local.sha) return local;

  const localIsAncestor = (await exec("git", ["merge-base", "--is-ancestor", local.sha, remoteSha], pipeline.worktreeDir));
  if (localIsAncestor.code === 0) {
    const merge = (await exec("git", ["merge", "--ff-only", "--no-overwrite-ignore", remoteSha], pipeline.worktreeDir));
    if (merge.code !== 0) return failure("fast-forwarding the pipeline worktree to its remote repair", merge);
    return { ok: true, sha: remoteSha };
  }
  if (localIsAncestor.code !== 1) return failure("comparing local and remote pipeline revisions", localIsAncestor);

  const remoteIsAncestor = (await exec("git", ["merge-base", "--is-ancestor", remoteSha, local.sha], pipeline.worktreeDir));
  if (remoteIsAncestor.code === 0) return local;
  if (remoteIsAncestor.code !== 1) return failure("comparing local and remote pipeline revisions", remoteIsAncestor);
  return { ok: false, error: "the local and remote pipeline branches diverged; fetch and merge the remote commits into this worktree before retrying review; both tips are preserved" };
}
