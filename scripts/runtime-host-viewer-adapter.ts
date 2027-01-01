#!/usr/bin/env bun-container
import { withoutUnsupportedApiCredentials } from "../src/lib/environmentIsolation";

/* FIRST, and before every other import: the claim has to precede the modules
   below, which resolve the operator's state directory while they load (#1905).
   In production the runtime host has already exported its own owner, and the
   adapter inherits it; this admits a standalone run. */
import "../src/lib/state/owner/deployAdapter";

import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { appDirIn } from "../bin/appDir.mjs";
import { probeHeadersFrom } from "../bin/internalService.mjs";
import { captureProcessIdentity, processIdentityStatus, sameRecordedProcessIdentity, type ProcessIdentity } from "../src/lib/processIdentity";
import { retireFencedManagedViewer, type ManagedContainerIdentity } from "../src/runtime-host/managedRetirement";
import { managedNativePreservationArgs, resumeRetirementOwner } from "../src/runtime-host/managedNativePreservation";
import { writeJsonDurably } from "../src/lib/state/durableJson";
import { redactMonitorText } from "../src/lib/monitor/redact";
import { CORE_ROLLBACK_MIRRORS, legacyRollbackMirrorBudget } from "../src/lib/state/checkpointRollbackMirrors";
import { assertProvisioningWritersExited } from "../src/lib/pipelines/provisionCheckoutCustody";
import { FileTransactionBusyError, withFileTransactionAttempt } from "../src/lib/state/fileTransaction";
import { structuredClaimIdentity } from "../src/lib/agent/structuredClaimIdentity";

import type {
  ViewerHealthEvidence,
  ViewerHealthProbeObservation,
  ViewerMcpRuntimeIdentity,
  ViewerMcpRuntimePublicationEvidence,
  ViewerMcpRuntimeReconciliation,
  ViewerReleaseIdentity,
  ViewerRuntimeHostHealthEvidence,
  ViewerDeploymentRetry,
} from "../src/lib/runtime/contracts";
import { CandidateBuildRefusal } from "../src/lib/runtime/contracts";
import { admittedMcpHealthProbe } from "../src/lib/mcp/healthProbeAdmission";
import {
  acknowledgeHotStateFence,
  HOT_STATE_BACKEND,
  HOT_STATE_RELEASE_REVISION_ENV,
  publishHotStateAuthority,
  readHotStateAuthority,
  restoreHotStateAuthority,
  withHotStateAuthorityAttempt,
  type HotStateAuthority,
} from "../src/lib/state/hotStateAuthority";
import {
  viewerComposeSnapshotWithoutUnsupportedApiCredentials,
  obsoleteManagedViewerContainers,
  viewerCandidateDockerArgs,
  viewerCandidateGateKey,
  viewerComposeServiceFromConfig,
  viewerRegistryBackendMode,
} from "../src/runtime-host/candidateContainer";
import { ensureCanonicalMirror, resolveCanonicalRevision } from "../src/runtime-host/canonicalMirror";
import { DeploymentRevisionRefused, isExactRevision, isRevisionPrefix } from "../src/lib/runtime/canonicalRevision";
import { connectionFailure, retryTransientNetwork } from "../src/lib/git/transientFailure";
import { allocateBuiltCandidatePort, candidatePortsFromEnvironmentLists, isCandidatePortAvailable } from "../src/runtime-host/candidatePort";
import { withBootstrapMcpHealthProbeAdmission } from "../src/runtime-host/bootstrapMcpHealthProbeAdmission";
import { ensureReleaseBuilder, retainReleaseDockerData } from "../src/runtime-host/releaseDockerRetention";
import { artifactKey, viewerCandidateContainerName, viewerCandidateImageName, viewerComposeSnapshotPath } from "../src/runtime-host/deploymentArtifacts";
import { runtimeHostServiceImageTag } from "../src/runtime-host/dockerNames";
import { bootstrapViewerRelease } from "../src/runtime-host/deploymentBootstrap";
import {
  parseRuntimeHostRehearsalReport,
  runtimeHostRehearsalDockerArgs,
} from "../src/runtime-host/hostRehearsal";
import {
  CANDIDATE_GATE_TARGET,
  CANDIDATE_PERFORMANCE_BOUNDS,
  candidateGateImageName,
  candidatePerformanceDetail,
  candidatePerformanceDockerArgs,
  dockerfileHasCandidateGate,
  parseCandidatePerformanceReport,
  type CandidatePerformanceEvidence,
} from "../src/runtime-host/candidatePerformance";
import {
  CANDIDATE_ARTIFACT_WORKFLOW, candidateArtifactAttemptBreaches, candidateArtifactVerdict,
  expectedCandidateArtifactRepository, parseCandidateArtifactEvidence, readCandidateArtifactEvidence,
} from "../src/runtime-host/candidateArtifactEvidence";
import { awaitCandidateLoadPreflight, candidateLoadSignals } from "../src/runtime-host/candidateLoadSampler";
import { CANDIDATE_REHEARSAL_ENTRY, type CandidateLocalCheck } from "../src/runtime-host/candidateStateRehearsal";
import { measureLocalCandidateState } from "./candidate-state-rehearsal";
import {
  awaitPromotedHandoff, candidateHandoffAdopted, candidateHandoffAtFence, candidateHandoffBlockingHosts, candidateHandoffMarkers, handoffProcessStatus, isHandoffEpochMap, readCandidateHandoffRows, readyActivation,
  retiredHandoffHosts, observeHistoricalDeaths, type MarkerDeathObservation, type CandidateHandoffFence,
} from "../src/runtime-host/candidateLiveHandoff";
import { adapterMarkerWitness, type MarkerWitness } from "../src/runtime-host/markerWitness";
import type { MarkerFenceObservations } from "../src/runtime-host/historicalMarkerScope";
import { McpHealthProbeAdmissions } from "../src/runtime-host/mcpHealthProbeAdmission";
import type { McpHealthProbeAdmissionConsumer } from "../src/runtime-host/mcpHealthProbeAdmissionChannel";
import { VIEWER_CONTROL_TOKEN_ENV } from "../src/lib/mcp/controlEndpoint";
import { probeControlUrl, probeMcpRuntime } from "../src/runtime-host/mcpRuntimeProbe";
import { McpRuntimeReleaseStore, stableMcpRuntimeRoot } from "../src/runtime-host/mcpRuntimeRelease";
import {
  clearRuntimeHostHandoffIntent,
  readRuntimeHostHandoffIntent,
  readRuntimeHostRelease,
  readRuntimeHostRollbackTarget,
  runtimeHostHandoffIntentFile,
  runtimeHostReleaseFile,
  runtimeHostRollbackTargetFile,
  writeRuntimeHostHandoffIntent,
  writeRuntimeHostRelease,
  writeRuntimeHostRollbackTarget,
} from "../src/runtime-host/hostRelease";
import {
  completeRuntimeHostHandoff,
  runtimeHostSuccessorName,
  stageRuntimeHostSuccessorContainer,
} from "../src/runtime-host/hostSuccessor";
import { probeRuntimeHostSuccessor } from "../src/runtime-host/runtimeHostStartup";
import {
  awaitHotStateActivation,
  awaitIncumbentHotStateRelease,
  fitHandOverBudgets,
  hotStateActivationApplies,
  hotStateActivationObservation,
  hotStateActivationPhase,
  hotStateActivationSatisfied,
  hotStateHandOverSummary,
  HOT_STATE_ACTIVATION_POLL_MS,
  HOT_STATE_ACTIVATION_TIMEOUT_MS,
  incumbentHotStateReleasePhase,
  INCUMBENT_RELEASE_NOT_REQUIRED,
  INCUMBENT_RELEASE_POLL_MS,
  INCUMBENT_RELEASE_TIMEOUT_MS,
  PROMOTE_ACTION_TIMEOUT_MS,
  PROMOTE_PUBLICATION_BUDGET_MS,
  ROLLBACK_ACTION_TIMEOUT_MS,
  ROLLBACK_READINESS_TIMEOUT_MS,
} from "../src/runtime-host/deploymentHotState";
import { adapterFailureOutput } from "../src/runtime-host/deploymentFailureReport";
import {
  candidateLogExcerpt,
  hasViewerDeploymentCapability,
  probeExcerpt,
  promotedViewerReadinessPhase,
  viewerDeploymentRegistryBackendMode,
  viewerDeploymentReleaseReady,
  viewerDeploymentServingActivationReady,
  viewerDeploymentStructuredHostStartup,
  viewerHealthFailureDetail,
  viewerHealthRequestPlan,
  viewerRefusesUnauthorized,
  VIEWER_UNAUTHORIZED_EXPECTATION,
  waitForViewerReadiness,
  type ViewerCandidateContainerState,
} from "../src/runtime-host/deploymentHealth";

const defaultConfigDir = process.env.XDG_CONFIG_HOME || path.join(process.env.HOME || "/home/user", ".config");
const stateDir = process.env.LLV_STATE_DIR || path.join(appDirIn(defaultConfigDir), "state");
const deploymentDir = path.join(stateDir, "deployments");
const mirrorDir = path.join(deploymentDir, "canonical.git");
const targetFile = process.env.LLV_VIEWER_DEPLOY_TARGET || path.join(stateDir, "viewer-release.json");
const canonicalRemote = process.env.LLV_VIEWER_CANONICAL_REMOTE || "https://github.com/Latand/delegatus.git";
const runtimeSocket = process.env.LLV_RUNTIME_HOST_SOCKET || path.join(stateDir, "runtime-host.sock");
const runtimeJournal = process.env.LLV_RUNTIME_JOURNAL || path.join(stateDir, "runtime-events.sqlite");
const stableEndpoint = `http://127.0.0.1:${Number(process.env.LLV_VIEWER_PORT || 8898)}`;
const runtimeHostImageTag = process.env.LLV_RUNTIME_HOST_IMAGE_TAG || runtimeHostServiceImageTag();
const mcpRuntimeRoot = stableMcpRuntimeRoot();
const mcpRuntimeStore = new McpRuntimeReleaseStore({ stateDir, stableRuntimeRoot: mcpRuntimeRoot });
const deploymentPackageRoot = process.env.LLV_DEPLOYMENT_PACKAGE_ROOT || path.resolve(import.meta.dir, "..");
const releaseSwitchIntentFile = path.join(stateDir, "viewer-release-switch-intent.json");
const adapterPhaseFile = process.env.LLV_DEPLOYMENT_ADAPTER_PHASE_FILE?.trim() || null;

function writeDurableJson(filename: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temporary = `${filename}.${process.pid}.${randomUUID()}.tmp`;
  const descriptor = fs.openSync(temporary, "wx", 0o600);
  try {
    fs.writeFileSync(descriptor, JSON.stringify(value));
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  fs.renameSync(temporary, filename);
  const directory = fs.openSync(path.dirname(filename), "r");
  try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
}

function removeDurableFile(filename: string): void {
  fs.rmSync(filename, { force: true });
  let directory: number;
  try { directory = fs.openSync(path.dirname(filename), "r"); }
  catch { return; }
  try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
}

let reportedAdapterPhase: string | null = null;
let adapterAction = "unknown";
let adapterActionStarted = 0;
let deploymentCandidate: string | undefined;

function reportAdapterPhase(action: string, phase: string): void {
  if (!adapterPhaseFile) return;
  const reported = `${action} :: ${phase}`;
  if (reported === reportedAdapterPhase) return;
  reportedAdapterPhase = reported;
  writeDurableJson(adapterPhaseFile, { action, phase, updatedAt: new Date().toISOString() });
}

/** While a transient network failure is retried, the deployment's phase says
    so, rather than the deploy reading as failed (#2220). */
function reportNetworkRetry(detail: string): void {
  /* The runtime host accepts only plain words, digits, and hyphens in a
     phase. Keep the cause (including the DNS hostname) while speaking that
     bounded phase contract. */
  const safeDetail = detail.replaceAll(".", "-").replace(/[^A-Za-z0-9 -]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
  reportAdapterPhase(adapterAction, `network unavailable - retrying - ${safeDetail}`.slice(0, 160));
}

async function commandResult(argv: string[], options: { cwd?: string; timeoutMs?: number; onSpawnFailure?: () => void } = {}): Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }> {
  const command = options.timeoutMs === undefined
    ? ["/usr/bin/setpriv", "--pdeathsig", "KILL", "--", ...argv]
    : ["/usr/bin/setsid", "--wait", "/usr/bin/setpriv", "--pdeathsig", "KILL", "--", ...argv];
  const launch = () => Bun.spawn(command, {
    cwd: options.cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...withoutUnsupportedApiCredentials(process.env), ...(options.onSpawnFailure ? { LC_ALL: "C" } : {}) },
  });
  let child: ReturnType<typeof launch>;
  try { child = launch(); }
  catch (error) {
    // Only failure to create the child proves that no request was sent.
    // Pipe and exit failures after this point leave dispatch uncertain.
    options.onSpawnFailure?.();
    throw error;
  }
  const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited] as const);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = options.timeoutMs === undefined ? null : new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), options.timeoutMs);
  });
  const result = timeout ? await Promise.race([output, timeout]) : await output;
  let stdout: string;
  let stderr: string;
  let code: number;
  let timedOut = false;
  if (result === "timeout") {
    timedOut = true;
    try { process.kill(-child.pid, "SIGKILL"); } catch {
      try { child.kill("SIGKILL"); } catch { /* the command already exited */ }
    }
    // A transport helper can outlive Git while keeping the pipes open. Do not
    // retry until every process in this command's owned group has exited and
    // both streams have reached EOF.
    [stdout, stderr, code] = await output;
  } else {
    if (timer) clearTimeout(timer);
    [stdout, stderr, code] = result;
  }
  /* A child the bound killed prints nothing about why; name the bound, which
     is also what lets a network step's retry recognize it. */
  const bound = timedOut ? `${argv.slice(0, 4).join(" ")} timed out after ${Math.round(options.timeoutMs! / 1_000)}s` : "";
  return { code, stdout: stdout.trim(), stderr: [bound, stderr.trim()].filter(Boolean).join("\n"), timedOut };
}

async function command(argv: string[], options: { cwd?: string; timeoutMs?: number } = {}): Promise<string> {
  const { code, stdout, stderr } = await commandResult(argv, options);
  if (code !== 0) throw new Error((stderr || `${argv[0]} failed`).slice(0, 1000));
  return stdout;
}

async function ensureMirror(requireCompleteHistory = false): Promise<void> {
  await ensureCanonicalMirror(
    { deploymentDir, mirrorDir, remote: canonicalRemote },
    { run: command, onRetry: reportNetworkRetry },
    requireCompleteHistory,
  );
}

/* The image build's registry pulls and the package install reach the network
   too (#2220: the Dockerfile frontend pull failed on "no such host"). Only a
   name-resolution or connection failure is retried, twice, 10 s and then 30 s
   later; the build cache keeps every finished layer, so a retry resumes where
   the network failed. The 30-minute `build-candidate` deadline bounds the
   whole of it. */
const BUILD_NETWORK_BACKOFF_MS = [10_000, 30_000] as const;

/** `command`, for a build step: BuildKit prints its verdict last, after the
    progress lines, so the error keeps the tail beside the head `command`
    keeps, and the retry classifies what the step actually died of. */
function retryBuildNetwork(argv: string[], options: { cwd?: string } = {}): Promise<string> {
  return retryTransientNetwork(async () => {
    const { code, stdout, stderr } = await commandResult(argv, options);
    if (code === 0) return stdout;
    const output = stderr || `${argv[0]} failed`;
    throw new Error(output.length <= 2_000 ? output : `${output.slice(0, 1_000)}\n…\n${output.slice(-1_000)}`);
  }, {
    backoffMs: BUILD_NETWORK_BACKOFF_MS,
    classify: (error) => {
      /* BuildKit prints recovery and step output before its final verdict. A
         transient warning that recovered must not turn a later permanent
         failure into three full builds. Classify only the failed verdict at
         the end; retain the bounded full output in the thrown error. */
      const verdict = error.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).at(-1) ?? error;
      return connectionFailure(verdict);
    },
    onRetry: reportNetworkRetry,
    action: "retry the deploy",
  });
}

async function resolveRevision(requested: string, trackedBranch = false): Promise<string> {
  return resolveCanonicalRevision(requested, { mirrorDir, remote: canonicalRemote,
    trackedRef: trackedBranch || isRevisionPrefix(requested) ? `refs/heads/${process.env.LLV_SELF_UPDATE_BRANCH?.trim() || "main"}` : undefined }, { run: command, ensureMirror });
}

async function mirrorEntry(revision: string, filename: string): Promise<boolean> {
  return Boolean(await command(["git", "--git-dir", mirrorDir, "ls-tree", revision, "--", filename]));
}

export async function candidateRehearsalBaseline(
  previous: ViewerReleaseIdentity | null,
  readEntry: (revision: string, filename: string) => Promise<boolean>,
): Promise<{ state: "none" } | { state: "read"; previous: ViewerReleaseIdentity | null } | { state: "unavailable"; detail: string }> {
  if (!previous) return { state: "none" };
  try {
    return await readEntry(previous.revision, CANDIDATE_REHEARSAL_ENTRY)
      ? { state: "read", previous }
      : { state: "read", previous: null };
  } catch (error) {
    return { state: "unavailable", detail: error instanceof Error ? error.message : "mirror read failed" };
  }
}

async function mirrorTree(revision: string): Promise<string> {
  return command(["git", "--git-dir", mirrorDir, "rev-parse", "--verify", `${revision}^{tree}`]);
}

function artifactFile(container: string): string {
  return path.join(deploymentDir, "artifact-evidence", `${artifactKey(container)}.json`);
}

function launchIdFile(container: string, rollback = false): string {
  return path.join(deploymentDir, "artifact-evidence", `${artifactKey(container)}${rollback ? ".rollback" : ""}.cid`);
}

function handoffFile(container: string): string {
  return path.join(deploymentDir, "artifact-evidence", `${artifactKey(container)}.handoff.json`);
}

function stopFile(candidate: string, slot: "promote" | "rollback"): string {
  return path.join(deploymentDir, "artifact-evidence", `${artifactKey(candidate)}.${slot}-stop.json`);
}

function retirementFile(container: string): string {
  return path.join(deploymentDir, "artifact-evidence", `${artifactKey(container)}.retirement.json`);
}

function candidateRehearsalDirectory(container: string): string {
  return path.join(deploymentDir, "artifact-evidence", `${artifactKey(container)}.rehearsal`);
}

function retryCandidate(reason: ViewerDeploymentRetry["reason"], later?: string): ViewerDeploymentRetry {
  return { reason, after: new Date(Math.max(Date.now() + 30 * 60_000, Date.parse(later ?? "") || 0)).toISOString() };
}

function composeConfigFile(container: string): string {
  return viewerComposeSnapshotPath(stateDir, container);
}

function writeComposeConfig(container: string, config: string): void {
  const snapshot = viewerComposeSnapshotWithoutUnsupportedApiCredentials(config);
  viewerComposeServiceFromConfig(snapshot);
  const filename = composeConfigFile(container);
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temporary = `${filename}.${process.pid}.${randomUUID()}.tmp`;
  fs.writeFileSync(temporary, snapshot, { mode: 0o600, flag: "wx" });
  fs.renameSync(temporary, filename);
}

async function managedCandidatePorts(): Promise<Set<number>> {
  const output = await command(["docker", "container", "ls", "-a", "--filter", "label=dev.live-log-viewer.managed=1", "--format", "{{.ID}}"]);
  const environments: string[][] = [];
  for (const id of output.split("\n").map((item) => item.trim()).filter(Boolean)) {
    try {
      const value = JSON.parse(await command(["docker", "container", "inspect", "--format", "{{json .Config.Env}}", id])) as unknown;
      if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw new Error("managed Viewer environment is invalid");
      environments.push(value as string[]);
    } catch (error) {
      if (error instanceof Error && (error.message.includes("No such container") || error.message.includes("No such object"))) continue;
      throw error;
    }
  }
  return candidatePortsFromEnvironmentLists(environments);
}

function release(value: unknown): ViewerReleaseIdentity {
  if (!value || typeof value !== "object") throw new Error("release identity is invalid");
  const item = value as Partial<ViewerReleaseIdentity>;
  if (typeof item.image !== "string" || typeof item.container !== "string" || typeof item.endpoint !== "string" || typeof item.revision !== "string") {
    throw new Error("release identity is invalid");
  }
  return {
    image: item.image,
    container: item.container,
    endpoint: item.endpoint,
    revision: item.revision,
    ...(item.hotStateBackend === HOT_STATE_BACKEND ? { hotStateBackend: item.hotStateBackend } : {}),
    ...(item.mcpRuntime === undefined ? {} : { mcpRuntime: mcpRuntime(item.mcpRuntime) }),
    ...(typeof item.artifactEvidence === "boolean" ? { artifactEvidence: item.artifactEvidence } : {}),
  };
}

function mcpRuntime(value: unknown): ViewerMcpRuntimeIdentity {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("MCP runtime identity is invalid");
  const runtime = value as Partial<ViewerMcpRuntimeIdentity>;
  if ((runtime.source !== "legacy" && runtime.source !== "managed")
    || typeof runtime.revision !== "string"
    || !/^[0-9a-f]{40}$/.test(runtime.revision)
    || typeof runtime.artifactDigest !== "string"
    || !/^[0-9a-f]{64}$/.test(runtime.artifactDigest)
    || (runtime.source === "managed" && (typeof runtime.releaseId !== "string" || !/^[a-z0-9-]+$/.test(runtime.releaseId)))
    || (runtime.source === "legacy" && runtime.releaseId !== null)
    || (runtime.source === "managed" && typeof runtime.stagedAt !== "string")
    || (runtime.source === "legacy" && runtime.stagedAt !== null)) {
    throw new Error("MCP runtime identity is invalid");
  }
  return runtime as ViewerMcpRuntimeIdentity;
}

function runtimeHostGeneration(value: unknown): { image: string; revision: string; container: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("runtime-host generation is invalid");
  const generation = value as Record<string, unknown>;
  if (typeof generation.image !== "string" || typeof generation.revision !== "string" || typeof generation.container !== "string") {
    throw new Error("runtime-host generation is invalid");
  }
  return { image: generation.image, revision: generation.revision, container: generation.container };
}

async function buildCandidate(deploymentId: string, revision: string): Promise<ViewerReleaseIdentity> {
  const runtimeHome = process.env.HOME?.trim();
  if (!runtimeHome || !path.isAbsolute(runtimeHome)) {
    throw new Error("runtime-host HOME must be an absolute path before building a Viewer candidate");
  }
  if (isExactRevision(revision)) await resolveRevision(revision);
  else await ensureMirror();
  await command(["git", "--git-dir", mirrorDir, "cat-file", "-e", `${revision}^{commit}`]);
  const repository = await expectedCandidateArtifactRepository(canonicalRemote, () => mirrorEntry(revision, CANDIDATE_ARTIFACT_WORKFLOW));
  const binding = repository ? { revision, tree: await mirrorTree(revision) } : null;
  const artifact = repository && binding ? await readCandidateArtifactEvidence(repository, binding) : null;
  if (artifact && artifact.state !== "pass") throw new CandidateBuildRefusal(artifact.detail,
    artifact.state === "refused" ? undefined : retryCandidate("artifact-evidence", artifact.retryAfter));
  const sourceDir = path.join(deploymentDir, deploymentId, "source");
  fs.rmSync(path.dirname(sourceDir), { recursive: true, force: true });
  fs.mkdirSync(path.dirname(sourceDir), { recursive: true, mode: 0o700 });
  await command(["git", "--git-dir", mirrorDir, "worktree", "prune"]);
  await command(["git", "--git-dir", mirrorDir, "worktree", "add", "--detach", sourceDir, revision]);
  const container = viewerCandidateContainerName(deploymentId);
  const image = viewerCandidateImageName(revision, container);
  const hotStateBackend = fs.existsSync(path.join(sourceDir, "src", "lib", "state", "hotStateAuthority.ts"))
    ? HOT_STATE_BACKEND
    : undefined;
  let mcpRuntime: ViewerMcpRuntimeIdentity | null = null;
  try {
    const composeConfig = await command([
      "docker", "compose", "--project-directory", sourceDir, "-f", path.join(sourceDir, "docker-compose.yml"),
      "--profile", "*", "config", "--format", "json",
    ]);
    writeComposeConfig(container, composeConfig);
    const builder = await ensureReleaseBuilder(stateDir, args => command(["docker", ...args]));
    writeJsonDurably(path.join(deploymentDir, deploymentId, "docker-build.json"), { image, builder, startedAt: Date.now() });
    await retryBuildNetwork([
      "docker", "build", "--pull", "--builder", builder, "--load",
      "--build-arg", `LLV_RUNTIME_HOME=${runtimeHome}`,
      "--label", `dev.live-log-viewer.revision=${revision}`,
      ...(binding ? ["--label", `dev.live-log-viewer.tree=${binding.tree}`] : []),
      "-t", image, sourceDir,
    ]);
    /* #2761: the performance gate's image, the candidate plus a browser, from
       the same source and build cache; `verify-candidate` measures the board in
       it and removes it. */
    let dockerfile = "";
    try { dockerfile = fs.readFileSync(path.join(sourceDir, "Dockerfile"), "utf8"); } catch { /* the build above read its own */ }
    if (!artifact && dockerfileHasCandidateGate(dockerfile)) {
      await retryBuildNetwork([
        "docker", "build", "--target", CANDIDATE_GATE_TARGET, "--builder", builder, "--load",
        "--build-arg", `LLV_RUNTIME_HOME=${runtimeHome}`,
        "--label", `dev.live-log-viewer.revision=${revision}`,
        "-t", candidateGateImageName(image), sourceDir,
      ]);
    }
    if (artifact?.state === "pass") {
      const candidateImage = await candidateImageBinding(image);
      if (candidateImage.tree !== binding?.tree || candidateImage.revision !== revision) throw new Error("candidate image build identity disagrees with its artifact evidence");
      writeDurableJson(artifactFile(container), { candidateImage: candidateImage.id, evidence: artifact.evidence });
    }
    await retryBuildNetwork([process.execPath, "install", "--frozen-lockfile", "--production"], { cwd: sourceDir });
    await command([process.execPath, "run", "build:mcp"], { cwd: sourceDir });
    mcpRuntime = mcpRuntimeStore.stagePreparedPackage(sourceDir, deploymentId, revision);
    mcpRuntimeStore.installStableLauncher(deploymentPackageRoot);
  } catch (error) {
    if (mcpRuntime) mcpRuntimeStore.retire(mcpRuntime);
    try { await command(["docker", "image", "rm", image]); } catch { /* image construction may have failed */ }
    await removeCandidateGateImage(image);
    fs.rmSync(artifactFile(container), { force: true });
    fs.rmSync(composeConfigFile(container), { force: true });
    throw error;
  } finally {
    try { await command(["git", "--git-dir", mirrorDir, "worktree", "remove", "--force", sourceDir]); }
    catch { fs.rmSync(sourceDir, { recursive: true, force: true }); }
  }
  try {
    const port = await allocateBuiltCandidatePort(deploymentId, {
      base: Number(process.env.LLV_VIEWER_CANDIDATE_PORT_BASE || 18_000),
      slots: 2_000,
      reservedPorts: managedCandidatePorts,
      isAvailable: isCandidatePortAvailable,
      removeImage: async () => { await command(["docker", "image", "rm", image]); },
      removeComposeSnapshot: () => { fs.rmSync(composeConfigFile(container), { force: true }); },
    });
    if (!mcpRuntime) throw new Error("candidate MCP runtime staging did not complete");
    return {
      revision,
      image,
      container,
      endpoint: `http://127.0.0.1:${port}`,
      ...(hotStateBackend ? { hotStateBackend } : {}),
      mcpRuntime,
      artifactEvidence: artifact !== null,
    };
  } catch (error) {
    if (mcpRuntime) mcpRuntimeStore.retire(mcpRuntime);
    throw error;
  }
}

async function containerExists(container: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
  try { await command(["docker", "container", "inspect", container], { timeoutMs }); return true; }
  catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message.includes("No such container") || message.includes("No such object")) return false;
    throw error;
  }
}

async function startCandidate(candidate: ViewerReleaseIdentity, beforeStart?: () => void): Promise<void> {
  const port = Number(new URL(candidate.endpoint).port);
  if (await containerExists(candidate.container)) {
    const container = await bindCandidateContainer(candidate, true);
    const state = await command(["docker", "inspect", "--format", "{{.State.Status}}", container]);
    if (state !== "running" && !await isCandidatePortAvailable(port)) throw new Error("candidate Viewer port is unavailable before restart");
    beforeStart?.();
    await command(["docker", "start", container]);
    return;
  }
  await createCandidateContainer(candidate, beforeStart);
  await bindCandidateContainer(candidate, true);
}

async function bindCandidateContainer(candidate: ViewerReleaseIdentity, recordIfMissing = false): Promise<string> {
  if (candidate.artifactEvidence !== true) return candidate.container;
  const filename = artifactFile(candidate.container);
  const saved = JSON.parse(fs.readFileSync(filename, "utf8")) as { candidateImage?: unknown; containerId?: unknown; evidence?: unknown };
  const built = await candidateImageBinding(candidate.image);
  const actual = JSON.parse(await command(["docker", "container", "inspect", "--format", "{{json .}}", candidate.container])) as {
    Id?: unknown; Image?: unknown;
  };
  if (built.revision !== candidate.revision || saved.candidateImage !== built.id || actual.Image !== built.id
    || typeof actual.Id !== "string" || !/^[a-f0-9]{64}$/.test(actual.Id)) {
    throw new Error("candidate container image does not match the artifact-bound build");
  }
  const tree = await mirrorTree(candidate.revision);
  const verdict = candidateArtifactVerdict(parseCandidateArtifactEvidence(JSON.stringify(saved.evidence)), { revision: candidate.revision, tree });
  if (verdict.state !== "pass") throw new Error(`candidate container has no valid saved artifact envelope: ${verdict.detail}`);
  if (artifactContainerId(candidate.container) !== actual.Id) {
    throw new Error("candidate container ID differs from the artifact-bound container");
  }
  if (typeof saved.containerId !== "string") {
    if (!recordIfMissing) throw new Error("artifact evidence has no bound candidate container ID");
    writeDurableJson(filename, { ...saved, containerId: actual.Id });
  }
  fs.rmSync(launchIdFile(candidate.container), { force: true });
  return actual.Id;
}

async function createCandidateContainer(candidate: ViewerReleaseIdentity, beforeStart?: () => void): Promise<void> {
  if (!await isCandidatePortAvailable(Number(new URL(candidate.endpoint).port))) throw new Error("candidate Viewer port is unavailable before start");
  const composeService = viewerComposeServiceFromConfig(fs.readFileSync(composeConfigFile(candidate.container), "utf8"));
  // The host owns both paths. A Viewer-only Compose snapshot can omit the
  // host's journal override or include stale aliases from the env file.
  Object.assign(composeService.environment, {
    LLV_RUNTIME_JOURNAL: runtimeJournal, DELEGATUS_RUNTIME_JOURNAL: runtimeJournal,
    DELEGATUS_RUNTIME_HOST_SOCKET: runtimeSocket,
  });
  const args = viewerCandidateDockerArgs(candidate, composeService, { runtimeSocket });
  // Docker writes this ID at creation, before starting the entrypoint.
  // A failed start can leave a container even if run returns no stdout.
  if (candidate.artifactEvidence || (beforeStart && priorManagedStop(candidate)?.exitConfirmed)) {
    args.splice(2, 0, "--cidfile", launchIdFile(candidate.container, !!beforeStart));
  }
  beforeStart?.();
  await command(args);
}

interface RollbackIncumbent {
  id: string;
  startedAt: string;
  status: "created" | "exited" | "restarting" | "running";
}

async function inspectRollbackIncumbent(
  previous: Pick<ViewerReleaseIdentity, "container" | "image" | "revision">,
  timeoutMs = PROBE_TIMEOUT_MS,
  removingId?: string,
  expectedName?: string,
): Promise<RollbackIncumbent | null> {
  const result = await commandResult(["docker", "container", "inspect", "--format",
    '{"id":{{json .Id}},"image":{{json .Config.Image}},"revision":{{json (index .Config.Labels "dev.live-log-viewer.revision")}},"managed":{{json (index .Config.Labels "dev.live-log-viewer.managed")}},"status":{{json .State.Status}},"startedAt":{{json .State.StartedAt}},"name":{{json .Name}}}',
    previous.container], { timeoutMs });
  if (result.code !== 0 && /No such (?:container|object)/.test(result.stderr)) return null;
  try {
    if (result.code !== 0) throw new Error("container inspection failed");
    const value = JSON.parse(result.stdout) as Partial<Omit<RollbackIncumbent, "status"> & ManagedContainerIdentity> & { status?: string; name?: string };
    if (typeof value.id !== "string" || !/^[a-f0-9]{64}$/.test(value.id)
      || (expectedName !== undefined && value.name !== "/" + expectedName)
      || value.image !== previous.image || value.revision !== previous.revision || value.managed !== "1"
      || typeof value.startedAt !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(value.startedAt)
      || !Number.isFinite(Date.parse(value.startedAt))) throw new Error("container identity did not match");
    if (value.status === "removing" && value.id === removingId) {
      if (await removalConfirmed(value.id, removalDeadline(), true)) return null;
      throw new Error("container removal is still in progress");
    }
    if ((value.status !== "created" && value.status !== "exited" && value.status !== "restarting" && value.status !== "running")
      || (value.status === "running" && value.startedAt.startsWith("0001-"))) throw new Error("container identity did not match");
    return { id: value.id, startedAt: value.startedAt, status: value.status };
  } catch (error) {
    throw new Error("rollback incumbent identity is unverifiable", { cause: error });
  }
}

/** A rollback can lose its inspection reply after Docker starts the new
    standby. Older adapters left no creation receipt. In either case require
    the active ready writer, original image and proof that the old ID is gone. */
async function recoverStandbyBinding(previous: ViewerReleaseIdentity, incumbent: RollbackIncumbent, oldId: string): Promise<boolean> {
  const authority = readHotStateAuthority(stateDir);
  const owner = authority?.activationOwner;
  const runtime = previous.mcpRuntime;
  const receipt = launchIdFile(previous.container, true);
  const createdId = readLaunchId(receipt);
  if (incumbent.status !== "running" || authority?.mode !== "sqlite" || authority.releaseRevision !== previous.revision
    || !authority.activationReadyAt || !authority.releaseReadyAt || !owner?.startIdentity || !owner.bootEpoch
    || processIdentityStatus(owner) !== "alive" || !targetMatches(readCurrentRelease(), previous)
    || runtime?.source !== "managed" || runtime.revision !== previous.revision
    || readLaunchId(launchIdFile(previous.container)) !== undefined || (createdId !== undefined && createdId !== incumbent.id)
    || await containerExists(oldId)) return false;
  const file = artifactFile(previous.container);
  const original = fs.readFileSync(file, "utf8");
  const saved = JSON.parse(original);
  if (oldId !== saved.containerId || !/^sha256:[a-f0-9]{64}$/.test(saved.candidateImage)) return false;
  const observed = JSON.parse(await command(["docker", "container", "inspect", "--format",
    '{"id":{{json .Id}},"name":{{json .Name}},"imageId":{{json .Image}},"pid":{{json .State.Pid}},"created":{{json .Created}}}',
    previous.container], { timeoutMs: PROBE_TIMEOUT_MS }));
  const created = Date.parse(observed.created);
  if (observed.id !== incumbent.id || observed.name !== "/" + previous.container || observed.pid !== owner.pid
    || observed.imageId !== saved.candidateImage || !(created <= Date.parse(incumbent.startedAt)
      && Date.parse(incumbent.startedAt) <= Date.parse(authority.activationReadyAt))) return false;
  const { rollbackAtCreation } = await import("../src/lib/runtime/deploymentLedger");
  const rollback = rollbackAtCreation(stateDir, created, createdId === incumbent.id);
  if (!rollback?.previous || !releasesEqual(rollback.previous, previous)) return false;
  // If inspection failed the adapter did not return its MCP publication.
  // Only Docker's receipt for this exact launch replaces that witness.
  if (createdId === undefined && !rollback.mcpRuntime.publications.some(publication => publication.action === "restore" && publication.durable
      && publication.revision === runtime.revision && publication.releaseId === runtime.releaseId
      && publication.artifactDigest === runtime.artifactDigest
      && Date.parse(rollback.createdAt) <= Date.parse(publication.publishedAt)
      && Date.parse(publication.publishedAt) <= Date.parse(rollback.updatedAt))) return false;
  return withHotStateAuthorityAttempt(stateDir, () => {
    if (!sameAuthority(authority, readHotStateAuthority(stateDir)) || !targetMatches(readCurrentRelease(), previous)
      || readLaunchId(receipt) !== createdId || readLaunchId(launchIdFile(previous.container)) !== undefined
      || processIdentityStatus(owner) !== "alive" || fs.readFileSync(file, "utf8") !== original) return false;
    writeJsonDurably(file, { ...saved, containerId: incumbent.id, reboundFrom: oldId, rollback: rollback.deploymentId });
    if (createdId) removeDurableFile(receipt);
    return true;
  });
}

/** The host that verified the candidate need not be the one promoting it.
    Check the immutable predecessor binding again before fencing the writer. */
async function checkRollbackBinding(previous: ViewerReleaseIdentity, incumbent: RollbackIncumbent | null): Promise<void> {
  if (!previous.artifactEvidence) return;
  const expected = artifactContainerId(previous.container);
  if (!expected || (incumbent ? expected !== incumbent.id && !await recoverStandbyBinding(previous, incumbent, expected)
    : await containerExists(expected))) {
    throw new Error("rollback incumbent identity differs from the launched artifact");
  }
  if (!incumbent) {
    const saved = JSON.parse(fs.readFileSync(artifactFile(previous.container), "utf8"));
    const image = await command(["docker", "image", "inspect", "--format", "{{.Id}}", previous.image], { timeoutMs: PROBE_TIMEOUT_MS });
    if (!/^sha256:[a-f0-9]{64}$/.test(image) || image !== saved.candidateImage) {
      throw new Error("rollback incumbent identity cannot be recreated from the saved image");
    }
    viewerComposeServiceFromConfig(fs.readFileSync(composeConfigFile(previous.container), "utf8"));
  }
}

/** A rollback can recreate a missing standby from its snapshot. Only the ID
    recorded by that Docker invocation may replace the missing container. */
async function bindRecreatedStandby(previous: ViewerReleaseIdentity, incumbent: RollbackIncumbent, assertRestored: () => void) {
  const promotionFile = managedStopPath(previous);
  const stop = promotionFile ? readManagedStop(promotionFile) : null;
  if (!previous.artifactEvidence && !stop?.exitConfirmed) return;
  const receipt = launchIdFile(previous.container, true);
  const created = readLaunchId(receipt);
  if (created === undefined) return checkRollbackBinding(previous, incumbent);
  if (created !== incumbent.id) throw new Error("rollback incumbent identity differs from its recreation receipt");
  const stoppedId = stop?.recreatedId ?? stop?.id;
  if (stop && (!stop.exitConfirmed || !stop.restartAdmitted
    || (stoppedId && stoppedId !== created && await containerExists(stoppedId)))) {
    throw new Error("rollback cannot replace an unresolved promotion stop");
  }
  if (previous.artifactEvidence) {
    const file = artifactFile(previous.container);
    const original = fs.readFileSync(file, "utf8");
    const saved = JSON.parse(original);
    const prior = artifactContainerId(previous.container);
    if (!prior || prior !== saved.containerId || (stoppedId && prior !== stoppedId && prior !== created)
      || (prior !== created && await containerExists(prior))) {
      throw new Error("rollback incumbent identity cannot replace a surviving container");
    }
    const image = await command(["docker", "container", "inspect", "--format", "{{.Image}}", created], { timeoutMs: PROBE_TIMEOUT_MS });
    assertRestored();
    if (!/^sha256:[a-f0-9]{64}$/.test(image) || image !== saved.candidateImage
      || readLaunchId(receipt) !== created || fs.readFileSync(file, "utf8") !== original) {
      throw new Error("rollback incumbent identity changed during recreation");
    }
    writeJsonDurably(file, { ...saved, containerId: created });
  }
  assertRestored();
  if (promotionFile && stop) writeJsonDurably(promotionFile, { ...stop, recreatedId: created });
  removeDurableFile(receipt);
}

async function startRollbackIncumbent(previous: ViewerReleaseIdentity, assertRestored: () => void): Promise<void> {
  if (previous.hotStateBackend !== HOT_STATE_BACKEND) {
    await startCandidate(previous, assertRestored);
    return;
  }
  let incumbent = await inspectRollbackIncumbent(previous);
  assertRestored();
  if (incumbent) await bindRecreatedStandby(previous, incumbent, assertRestored);
  else await checkRollbackBinding(previous, null);
  assertRestored();
  // A promotion stop can outlive its adapter even if publication never
  // moved the target. Do not accept a health reply ahead of that stop.
  const file = managedStopPath(previous);
  const stop = file && readManagedStop(file);
  if (file && stop) {
    const expected = stop.recreatedId ?? stop.id;
    if (incumbent ? incumbent.id !== expected : !stop.exitConfirmed
      || (previous.artifactEvidence && artifactContainerId(previous.container) !== expected) || await containerExists(expected)) {
      throw new Error("rollback incumbent identity differs from the promotion stop");
    }
    assertRestored();
    if (!stop.refused && !stop.restartAdmitted) {
      if (incumbent && incumbent.status !== "exited") {
        await waitForManagedStop(stop.id, stop.deadlineMs, ceiling => {
          const remaining = Math.floor(hostActionDeadlineMs() - (performance.now() - adapterActionStarted) - PROBE_TIMEOUT_MS);
          if (remaining <= 0) throw new Error("rollback deadline exhausted before stop confirmation");
          return Math.min(ceiling, remaining);
        });
        assertRestored();
        incumbent = await inspectRollbackIncumbent(previous);
        assertRestored();
      }
      if (incumbent || !stop.exitConfirmed) assertStoppedContainer(incumbent, stop.id);
      // Recovery after a successful start must not wait for a second exit.
      writeJsonDurably(file, { ...stop, exitConfirmed: true, restartAdmitted: true });
      assertRestored();
    }
  }
  if (!incumbent) {
    if (!previous.artifactEvidence && !stop) return createCandidateContainer(previous, assertRestored);
    const receipt = launchIdFile(previous.container, true);
    const pending = readLaunchId(receipt);
    if (pending && await containerExists(pending)) throw new Error("rollback standby survived under another name");
    assertRestored();
    if (pending !== undefined) removeDurableFile(receipt);
    let failure: string | undefined;
    try { await createCandidateContainer(previous, assertRestored); }
    catch (error) {
      failure = error instanceof Error ? redactMonitorText(error.message) : "rollback Docker launch failed";
    }
    // A lost launch reply can still leave a healthy standby. If observation
    // also fails, keep the original diagnostic first in the bounded report.
    try {
      if (!readLaunchId(receipt)) throw new Error("rollback standby creation has no verified container ID");
      const replacement = await inspectRollbackIncumbent(previous);
      assertRestored();
      if (!replacement) throw new Error("recreated rollback standby is absent");
      await bindRecreatedStandby(previous, replacement, assertRestored);
      if (replacement.status !== "running" && replacement.status !== "restarting") throw new Error("recreated rollback standby failed to start");
    } catch (error) {
      if (!failure) throw error;
      const observation = error instanceof Error ? redactMonitorText(error.message) : "standby inspection failed";
      throw new Error(`${failure.slice(0, 240)}. ${observation.slice(0, 240)}`, { cause: error });
    }
    return;
  }
  if (incumbent.status === "restarting") return;
  const running = incumbent.status === "running";
  let restart = false;
  if (running) {
    // Older instrumentation fails once for the lifetime of its process. Use
    // the current Docker generation's logs so a successful restart erases the
    // authorization to restart again, even if the adapter itself restarts.
    const logs = await commandResult(["docker", "logs", "--since", incumbent.startedAt, "--tail", "200", incumbent.id],
      { timeoutMs: PROBE_TIMEOUT_MS });
    assertRestored();
    if (logs.code !== 0) throw new Error("rollback incumbent identity has no verifiable generation logs");
    const fenceFailure = "hot-state cutover cannot replace an active rollback fence";
    if ([logs.stdout, logs.stderr].some(output => output.includes(fenceFailure))) {
      // Next can wrap the error, and a newer Viewer can recover after logging
      // it. Require a fresh 500 from this release before restarting it.
      const { root } = viewerHealthRequestPlan(previous.endpoint, optionalServiceToken(previous), probeHeadersFrom(stateDir));
      const response = await fetchStatus(root.url, root.headers, { readBody: false });
      assertRestored();
      restart = response.status === 500;
    }
  } else {
    const port = Number(new URL(previous.endpoint).port);
    const available = await isCandidatePortAvailable(port);
    assertRestored();
    if (!available) throw new Error("rollback incumbent port is unavailable before start");
  }
  const current = await inspectRollbackIncumbent(previous);
  assertRestored();
  if (current?.id !== incumbent.id || current.startedAt !== incumbent.startedAt || current.status !== incumbent.status) {
    throw new Error("rollback incumbent identity changed before start or restart");
  }
  if (running && !restart) return;
  await command(restart ? ["docker", "restart", "--time", "5", incumbent.id] : ["docker", "start", incumbent.id],
    { timeoutMs: restart ? 12_000 : PROBE_TIMEOUT_MS });
}

function readRetirement(container: string): { id: string | null; image: string; revision: string; retired: boolean } | null {
  let raw: string;
  try { raw = fs.readFileSync(retirementFile(container), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const saved = JSON.parse(raw);
  if (typeof saved?.image !== "string" || !saved.image || typeof saved.revision !== "string" || !saved.revision || typeof saved.retired !== "boolean"
    || (saved.id !== null && (typeof saved.id !== "string" || !/^[a-f0-9]{64}$/.test(saved.id)))) {
    throw new Error("candidate retirement identity is invalid");
  }
  return saved;
}

function removalDeadline(): number {
  return Math.min(adapterActionStarted + hostActionDeadlineMs() - PROBE_TIMEOUT_MS, performance.now() + 30_000);
}

async function removalConfirmed(id: string, deadline: number, wait: boolean): Promise<boolean> {
  for (;;) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) return false;
    if (!await containerExists(id, Math.min(remaining, PROBE_TIMEOUT_MS))) return true;
    if (!wait) return false;
    await Bun.sleep(Math.min(250, Math.max(0, deadline - performance.now())));
  }
}

/** Docker may complete rm after the client has lost its reply. No name
    lookup or second removal can settle that first request. */
async function removeViewerContainer(id: string, force: boolean): Promise<void> {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("invalid container ID for retirement");
  const deadline = removalDeadline();
  const timeoutMs = Math.min(20_000, Math.floor(deadline - performance.now()) - PROBE_TIMEOUT_MS);
  if (timeoutMs <= 0) throw new Error("container retirement deadline exhausted before removal");
  try {
    await command(["docker", "container", "rm", ...(force ? ["-f"] : []), id], { timeoutMs });
  } catch (error) {
    const uncertain = /timed out|timeout|unexpected EOF|connection reset|removal .*in progress/i.test(String(error));
    if (await removalConfirmed(id, deadline, uncertain)) return;
    throw error;
  }
}

function readLaunchId(file: string): string | null | undefined {
  let value: string;
  try { value = fs.readFileSync(file, "utf8").trim(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (!value) return null;
  if (!/^[a-f0-9]{64}$/.test(value)) throw new Error("Docker launch ID is invalid");
  return value;
}

function artifactContainerId(container: string): string | null | undefined {
  const created = readLaunchId(launchIdFile(container));
  let saved: unknown;
  try { saved = JSON.parse(fs.readFileSync(artifactFile(container), "utf8"))?.containerId ?? null; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (created && saved != null && created !== saved) throw new Error("candidate container ID differs from its launch");
  // Distinguish legacy releases (no evidence) from an unbound launch.
  if (created === undefined && saved === undefined) return undefined;
  const id = saved ?? created;
  if (id == null || id === "") return null;
  if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id)) throw new Error("candidate artifact container ID is invalid");
  return id;
}

async function retireRelease(candidate: Omit<ViewerReleaseIdentity, "endpoint">, retainedImages?: ReadonlySet<string>): Promise<void> {
  const prior = readRetirement(candidate.container);
  if (prior && (prior.image !== candidate.image || prior.revision !== candidate.revision)) {
    throw new Error("candidate retirement belongs to another release");
  }
  if (prior?.retired) return;
  const stop = readManagedStop(stopFile(candidate.container, "rollback"));
  // Cooperative rollback has no forced stop. Use the container ID bound
  // at candidate launch and preserve it even after removing the artifact.
  const artifactId = !prior && candidate.artifactEvidence ? artifactContainerId(candidate.container) : undefined;
  const container = prior?.id === null ? null : await inspectRollbackIncumbent(
    prior?.id ? { ...candidate, container: prior.id } : candidate,
    PROBE_TIMEOUT_MS, prior?.id ?? artifactId ?? stop?.id,
    prior?.id ? candidate.container : undefined,
  );
  // A build can fail before creating any container. An absent ID permits
  // artifact cleanup only after Docker has confirmed the name is absent.
  const id = prior ? prior.id : candidate.artifactEvidence ? artifactId ?? null : stop?.id ?? container?.id ?? null;
  if ((id !== null && (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id)))
    || (stop && id !== stop.id) || (container && container.id !== id)
    || (!prior && !container && id && await containerExists(id))) {
    throw new Error("candidate retirement does not match its original container");
  }
  if (stop && container) assertStoppedContainer(container, stop.id);
  const receipt = retirementFile(candidate.container);
  const binding = { container: candidate.container, id, image: candidate.image, revision: candidate.revision };
  if (!prior) writeJsonDurably(receipt, { ...binding, retired: false });
  if (container) await removeViewerContainer(container.id, !stop);
  if (!retainedImages?.has(candidate.image)) {
    try { await command(["docker", "image", "rm", candidate.image]); } catch { /* another retained release may use this image */ }
    await removeCandidateGateImage(candidate.image);
  }
  fs.rmSync(artifactFile(candidate.container), { force: true });
  fs.rmSync(launchIdFile(candidate.container), { force: true });
  fs.rmSync(launchIdFile(candidate.container, true), { force: true });
  fs.rmSync(handoffFile(candidate.container), { force: true });
  fs.rmSync(stopFile(candidate.container, "promote"), { force: true });
  fs.rmSync(candidateRehearsalDirectory(candidate.container), { recursive: true, force: true });
  fs.rmSync(composeConfigFile(candidate.container), { force: true });
  if (candidate.mcpRuntime) mcpRuntimeStore.retire(candidate.mcpRuntime);
  // The journal records terminal rollback after this action returns. Keep
  // the original ID across that gap, including a crash after Docker removal.
  writeJsonDurably(receipt, { ...binding, retired: true });
  fs.rmSync(stopFile(candidate.container, "rollback"), { force: true });
}

async function retainOnly(releases: ViewerReleaseIdentity[]): Promise<void> {
  if (releases.length === 0) throw new Error("at least one retained release is required");
  const output = await command(["docker", "container", "ls", "-a", "--no-trunc", "--filter", "label=dev.live-log-viewer.managed=1", "--format", "{{.ID}} {{.Names}}"]);
  const containers = new Map<string, string>();
  for (const row of output.split("\n").filter(Boolean)) {
    const match = /^([a-f0-9]{64}) ([\w.-]+)$/.exec(row);
    if (!match) throw new Error("Docker returned an invalid managed container identity");
    containers.set(match[2]!, match[1]!);
  }
  const keep = releases.map(item => item.container);
  const retainedImages = new Set(releases.map((item) => item.image));
  const inventoryKeys = new Map([...containers].map(([name, id]) => [id, artifactKey(name)]));
  const renamedIds = new Set<string>();
  const protectBinding = (key: string, id: unknown) => {
    if (typeof id === "string" && inventoryKeys.has(id) && inventoryKeys.get(id) !== key) renamedIds.add(id);
  };
  // Docker preserves the managed label across a rename. Check retained
  // identities before an obsolete-name sweep can touch either release.
  const protectedIds = new Map<string, string>();
  for (const [index, retained] of releases.entries()) {
    const bound = artifactContainerId(retained.container);
    const listed = containers.get(retained.container);
    if ((retained.artifactEvidence && !bound) || (listed && bound !== undefined && bound !== listed)) {
      throw new Error("retained Viewer identity differs from its launch");
    }
    const stop = index === 0 ? null : readManagedStop(index === 1
      ? stopFile(releases[0]!.container, "promote") : stopFile(retained.container, "rollback"));
    for (const id of [bound, listed, readLaunchId(launchIdFile(retained.container, true)), stop?.id, stop?.recreatedId]) {
      if (!id) continue;
      if (protectedIds.has(id) && protectedIds.get(id) !== retained.container) {
        throw new Error("retained Viewer identities overlap");
      }
      protectedIds.set(id, retained.container);
    }
  }
  for (const [name, id] of containers) {
    const expected = protectedIds.get(id);
    if (expected && expected !== name) throw new Error("a retained Viewer survived under another name");
  }
  // A lost removal reply or an interrupted adapter may leave only the
  // receipt. Finish the artifacts after confirming the original ID is gone.
  const evidence = path.dirname(retirementFile(releases[0]!.container));
  if (fs.statSync(evidence, { throwIfNoEntry: false })) {
    const absent: string[] = [];
    for (const file of fs.readdirSync(evidence)) {
      // A name mismatch can refuse retirement before its first receipt.
      // Include the identity captured at creation in every later sweep.
      const launch = /^([a-f0-9]{24})(?:\.rollback)?\.cid$/.exec(file);
      if (launch) {
        protectBinding(launch[1]!, readLaunchId(path.join(evidence, file)));
        continue;
      }
      const binding = /^([a-f0-9]{24})(\.rollback-stop)?\.json$/.exec(file);
      if (binding) {
        const value = JSON.parse(fs.readFileSync(path.join(evidence, file), "utf8"));
        protectBinding(binding[1]!, binding[2] ? value?.id : value?.containerId);
        continue;
      }
      if (!/^[a-f0-9]{24}\.retirement\.json$/.test(file)) continue;
      const pending = JSON.parse(fs.readFileSync(path.join(evidence, file), "utf8"));
      const name = pending?.container;
      protectBinding(file.slice(0, 24), pending?.id);
      if (pending?.retired !== false || typeof name !== "string" || !/^[\w.-]+$/.test(name)
        || path.basename(retirementFile(name)) !== file || keep.includes(name) || containers.has(name)) continue;
      absent.push(name);
    }
    // Retiring even an absent candidate deletes its evidence. Finish
    // indexing every name before any of those files can be removed.
    for (const name of absent) {
      const prior = readRetirement(name);
      if (!prior || prior.retired || (prior.id && (protectedIds.has(prior.id) || await containerExists(prior.id)))) continue;
      await retireRelease({ container: name, image: prior.image, revision: prior.revision }, retainedImages);
    }
  }
  for (const container of obsoleteManagedViewerContainers([...containers.keys()], keep)) {
    const id = containers.get(container)!;
    if (renamedIds.has(id)) continue;
    // A health refusal may have reached its terminal write even though
    // Docker removal failed. Only resume cleanup for the original ID.
    const retirement = readRetirement(container);
    if (retirement) {
      if (!retirement.retired && retirement.id === id) {
        await retireRelease({ container, image: retirement.image, revision: retirement.revision }, retainedImages);
      }
      continue;
    }
    const stop = readManagedStop(stopFile(container, "rollback"));
    const artifactId = artifactContainerId(container);
    if ((artifactId !== undefined && artifactId !== id) || (stop && stop.id !== id)) continue;
    const image = await command(["docker", "container", "inspect", "--format", "{{.Config.Image}}", id]);
    if (artifactId || stop) {
      const revision = await command(["docker", "container", "inspect", "--format", '{{index .Config.Labels "dev.live-log-viewer.revision"}}', id]);
      await retireRelease({ container, image, revision, artifactEvidence: !!artifactId }, retainedImages);
      continue;
    }
    await removeViewerContainer(id, true);
    fs.rmSync(composeConfigFile(container), { force: true });
    fs.rmSync(artifactFile(container), { force: true });
    fs.rmSync(handoffFile(container), { force: true });
    fs.rmSync(stopFile(container, "promote"), { force: true });
    fs.rmSync(candidateRehearsalDirectory(container), { recursive: true, force: true });
    if (image && !retainedImages.has(image)) {
      try { await command(["docker", "image", "rm", image]); } catch { /* another container may use this image */ }
    }
  }
  /* The first release serves stable traffic. Later entries are durable rollback
     slots: keep their container, image, config and reserved port while freeing
     the application process and its scanner caches. */
  for (const rollback of releases.slice(1)) {
    if (rollback.hotStateBackend === HOT_STATE_BACKEND) {
      // A fenced retirement can already have stopped this rollback slot.
      const incumbent = await inspectRollbackIncumbent(rollback);
      const bound = artifactContainerId(rollback.container);
      const file = rollback === releases[1] ? stopFile(releases[0]!.container, "promote")
        : stopFile(rollback.container, "rollback");
      const prior = readManagedStop(file);
      if (prior?.refused) throw new Error("the retained Viewer stop was already refused");
      const listed = containers.get(rollback.container);
      if (!incumbent) {
        // A confirmed, subsequently removed slot is recoverable from the
        // original image and snapshot. An unknown stop is still outstanding.
        if ((prior && !prior.exitConfirmed) || (prior && bound !== undefined && prior.id !== bound)
          || (listed && listed !== (bound ?? prior?.id))) {
          throw new Error("retained Viewer identity changed after stop admission");
        }
        if (rollback.artifactEvidence || bound !== undefined) {
          await checkRollbackBinding({ ...rollback, artifactEvidence: true }, null);
        } else if (prior) {
          if (await containerExists(prior.id)) throw new Error("retained Viewer survived under another name");
          const image = await command(["docker", "image", "inspect", "--format", "{{.Id}}", rollback.image], { timeoutMs: PROBE_TIMEOUT_MS });
          if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw new Error("retained Viewer image is unavailable");
          viewerComposeServiceFromConfig(fs.readFileSync(composeConfigFile(rollback.container), "utf8"));
        }
        continue;
      }
      if (listed !== incumbent.id || ((rollback.artifactEvidence || bound !== undefined) && bound !== incumbent.id)) {
        throw new Error("retained Viewer identity differs from the Docker inventory or launched artifact");
      }
      if (prior && incumbent.id !== prior.id) throw new Error("retained Viewer identity changed after stop admission");
      if (incumbent.status === "running" || incumbent.status === "restarting") {
        const withinRetention = (ceiling: number) => {
          if (!targetMatches(readCurrentRelease(), releases[0]!)) throw new Error("serving Viewer changed during retention");
          const remaining = Math.floor(hostActionDeadlineMs() - (performance.now() - adapterActionStarted) - PROBE_TIMEOUT_MS);
          if (remaining <= 0) throw new Error("retention deadline exhausted during managed Viewer stop");
          return Math.min(remaining, ceiling);
        };
        await stopManagedViewer(incumbent.id, withinRetention, commandResult, file, 10);
        assertStoppedContainer(await inspectRollbackIncumbent(rollback), incumbent.id);
        recordManagedExit(file, incumbent.id);
      } else if (prior) {
        assertStoppedContainer(incumbent, prior.id);
        recordManagedExit(file, prior.id);
      }
    } else if (await containerExists(rollback.container)) {
      await command(["docker", "container", "stop", "--time", "10", rollback.container]);
    }
  }
  mcpRuntimeStore.retainOnly(releases.flatMap((item) => item.mcpRuntime ? [item.mcpRuntime] : []));
  const reportFile = path.join(deploymentDir, "docker-retention.json");
  // Docker removal and the standby stop already spent part of this action.
  // Leave time to reap the last CLI and report incomplete optional pruning.
  const deadline = Math.min(performance.now() + 25_000,
    adapterActionStarted + hostActionDeadlineMs() - PROBE_TIMEOUT_MS);
  try {
    const report = await retainReleaseDockerData(stateDir, releases, args => {
      const timeoutMs = Math.floor(deadline - performance.now());
      if (timeoutMs <= 0) throw new Error("Docker retention deadline");
      return command(["docker", ...args], { timeoutMs });
    });
    writeJsonDurably(reportFile, { ...report, at: new Date().toISOString() });
  } catch {
    // Release health already passed. Keep retention failures out of rollback.
    writeJsonDurably(reportFile, { state: "incomplete", at: new Date().toISOString() });
    console.warn("[deployment] Docker retention incomplete");
  }
}

function serviceToken(candidate: ViewerReleaseIdentity): string | null {
  return viewerCandidateGateKey(fs.readFileSync(composeConfigFile(candidate.container), "utf8"));
}

/** The same credential where the release may predate Compose snapshots: a
    release published by an older adapter has none to read, and the probe then
    resolves whatever the machine's own state offers, as any client does. */
function optionalServiceToken(release: ViewerReleaseIdentity): string | null {
  try {
    return serviceToken(release);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

const PROBE_TIMEOUT_MS = 5_000;

interface ProbeResponse {
  status: number;
  text: string;
  elapsedMs: number;
  error?: string;
}

/** A swallowed transport failure is indistinguishable from a fast rejection in
    the record afterwards, so the reason and the time it took travel with the
    status (#790). */
function probeFailureReason(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError") return `no answer within ${PROBE_TIMEOUT_MS} ms`;
    return probeExcerpt(`${error.name}: ${error.message}`, 120);
  }
  return "transport failure";
}

async function fetchStatus(
  url: string,
  headers: Record<string, string> = {},
  { readBody = true }: { readBody?: boolean } = {},
): Promise<ProbeResponse> {
  const startedAt = Date.now();
  try {
    const response = await fetch(url, { headers: { connection: "close", ...headers }, redirect: "manual", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    const text = readBody ? await response.text() : "";
    if (!readBody) await response.body?.cancel();
    return { status: response.status, text, elapsedMs: Date.now() - startedAt };
  } catch (error) {
    return { status: 0, text: "", elapsedMs: Date.now() - startedAt, error: probeFailureReason(error) };
  }
}

function observation(
  name: ViewerHealthProbeObservation["name"],
  url: string,
  response: ProbeResponse,
  expected: string,
  ok: boolean,
): ViewerHealthProbeObservation {
  return {
    name,
    url,
    status: response.status,
    elapsedMs: response.elapsedMs,
    expected,
    ok,
    ...(response.error ? { error: response.error } : {}),
    ...(ok || !response.text ? {} : { body: probeExcerpt(response.text) }),
  };
}

/** Read while the candidate is alive: a failed candidate is retired, and its
    container - the only place its own account of a 500 exists - with it. */
async function candidateContainerLog(container: string, tail = 40): Promise<string[]> {
  try {
    const child = Bun.spawn(["/usr/bin/setpriv", "--pdeathsig", "KILL", "--", "docker", "logs", "--tail", String(tail), container], {
      stdout: "pipe",
      stderr: "pipe",
      env: withoutUnsupportedApiCredentials(process.env),
    });
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return candidateLogExcerpt(`${stdout}\n${stderr}`, tail === 200 ? { maxLines: 200, maxChars: 500 } : {});
  } catch {
    return [];
  }
}

function referencedAssets(html: string): string[] {
  const assets = new Set<string>();
  for (const match of html.matchAll(/(?:src|href)=["']([^"']+)["']/g)) {
    const asset = match[1];
    if (asset?.startsWith("/_next/") && /\.(?:css|js)(?:\?|$)/.test(asset)) assets.add(asset);
  }
  return [...assets].sort();
}

async function containerState(container: string): Promise<ViewerCandidateContainerState> {
  if (!await containerExists(container)) return "missing";
  return await command(["docker", "inspect", "--format", "{{.State.Status}}", container], { timeoutMs: PROBE_TIMEOUT_MS }) === "running" ? "running" : "exited";
}

async function probeRoutes(
  candidate: ViewerReleaseIdentity,
  endpoint: string,
  expectedAssetsEndpoint?: string,
  reportPhase?: (phase: string) => void,
  requireServingActivation = false,
): Promise<ViewerHealthEvidence> {
  const token = serviceToken(candidate);
  const probeHeaders = probeHeadersFrom(stateDir);
  const requests = viewerHealthRequestPlan(endpoint, token, probeHeaders);
  const root = await fetchStatus(requests.root.url, requests.root.headers);
  const authenticated = requests.authenticated ? await fetchStatus(requests.authenticated.url, requests.authenticated.headers) : null;
  const unauthorized = requests.unauthorized ? await fetchStatus(requests.unauthorized.url, requests.unauthorized.headers) : null;
  const capability = await fetchStatus(requests.capability.url, requests.capability.headers);
  const deploymentCapable = hasViewerDeploymentCapability(capability.status, capability.text);
  const expectedRegistryBackendMode = viewerRegistryBackendMode(
    viewerComposeServiceFromConfig(fs.readFileSync(composeConfigFile(candidate.container), "utf8")),
  );
  const observedRegistryBackendMode = viewerDeploymentRegistryBackendMode(capability.status, capability.text);
  const registryBackendMatches = observedRegistryBackendMode === expectedRegistryBackendMode;
  const releaseReady = expectedAssetsEndpoint === undefined
    || viewerDeploymentReleaseReady(capability.status, capability.text);
  const servingActivationReady = !requireServingActivation
    || viewerDeploymentServingActivationReady(capability.status, capability.text);
  const html = authenticated?.status === 200 ? authenticated.text : root.text;
  const paths = referencedAssets(html);
  const assets = await Promise.all(paths.map(async (asset) => ({ path: asset, status: (await fetchStatus(`${endpoint}${asset}`)).status })));
  let expectedAssetsMatch = true;
  if (expectedAssetsEndpoint) {
    const expectedRequests = viewerHealthRequestPlan(expectedAssetsEndpoint, token, probeHeaders);
    const expectedRequest = expectedRequests.authenticated ?? expectedRequests.root;
    const expectedRoot = await fetchStatus(expectedRequest.url, expectedRequest.headers);
    expectedAssetsMatch = JSON.stringify(referencedAssets(expectedRoot.text)) === JSON.stringify(paths);
  }
  const processReady = true;
  const observations: ViewerHealthProbeObservation[] = [
    observation("root", requests.root.url, root, "200", root.status === 200),
    ...(authenticated && requests.authenticated
      ? [observation("authenticated", requests.authenticated.url, authenticated, "200", authenticated.status === 200)]
      : []),
    ...(unauthorized && requests.unauthorized
      ? [observation("unauthorized", requests.unauthorized.url, unauthorized, VIEWER_UNAUTHORIZED_EXPECTATION, viewerRefusesUnauthorized(unauthorized.status, unauthorized.text))]
      : []),
    observation(
      "capability",
      requests.capability.url,
      capability,
      "200 with capability viewer-deployments version 1",
      deploymentCapable,
    ),
  ];
  const ok = root.status === 200
    && (authenticated === null || authenticated.status === 200)
    && (unauthorized === null || viewerRefusesUnauthorized(unauthorized.status, unauthorized.text))
    && assets.length > 0
    && assets.every((asset) => asset.status === 200)
    && deploymentCapable
    && registryBackendMatches
    && releaseReady
    && servingActivationReady
    && expectedAssetsMatch;
  const startup = expectedAssetsEndpoint === undefined ? null : viewerDeploymentStructuredHostStartup(capability.status, capability.text);
  if (startup) {
    // Keep the last readable startup phase through transient probe failures.
    // The host's bounded phase reader accepts this fixed diagnostic vocabulary;
    // appending HTTP detail made it reject the entire timeout diagnostic.
    reportPhase?.(promotedViewerReadinessPhase(startup));
  }
  return {
    checkedAt: new Date().toISOString(), endpoint, processReady, rootStatus: root.status,
    authenticatedStatus: authenticated?.status ?? null, unauthorizedStatus: unauthorized?.status ?? null,
    assets, observations, ok,
    ...(ok ? {} : {
      detail: viewerHealthFailureDetail({
        observations,
        assets,
        deploymentCapable,
        registryBackendMatches,
        expectedRegistryBackendMode,
        observedRegistryBackendMode,
        releaseReady,
        servingActivationReady,
        expectedAssetsMatch,
      }) ?? "Viewer health gate failed",
    }),
  };
}

function rehearsalRegistryMode(release: ViewerReleaseIdentity) {
  return viewerRegistryBackendMode(viewerComposeServiceFromConfig(fs.readFileSync(composeConfigFile(release.container), "utf8")));
}

function handoffRows(release: ViewerReleaseIdentity, selection: Parameters<typeof readCandidateHandoffRows>[2]) {
  const mode = rehearsalRegistryMode(release);
  return readCandidateHandoffRows(stateDir, mode === "read" || mode === "sqlite", selection);
}

interface LiveHandoffRecord {
  revision: string;
  census: CandidateHandoffFence;
  preFenceDeaths?: MarkerDeathObservation;
  markerSources?: MarkerFenceObservations;
  fenced: boolean;
  fenceEpoch?: number;
  predecessor?: ViewerReleaseIdentity | null;
}

function readHandoff(candidate: ViewerReleaseIdentity, observed?: (bytes: string) => void): LiveHandoffRecord | null {
  const file = handoffFile(candidate.container);
  if (!fs.statSync(file, { throwIfNoEntry: false })) return null;
  const bytes = fs.readFileSync(file, "utf8");
  const value = JSON.parse(bytes);
  observed?.(bytes);
  if (value.revision !== candidate.revision || typeof value.fenced !== "boolean"
    || (value.fenceEpoch !== undefined && (!Number.isSafeInteger(value.fenceEpoch) || value.fenceEpoch < 1))) {
    throw new Error("the saved host census does not match this release");
  }
  // A previous controller stored one epoch map. Every one of its keys still owes adoption.
  if (value.predecessor === undefined && value.fenceEpoch === undefined && isHandoffEpochMap(value.census)) {
    return { ...value, census: { hosts: value.census, pendingMarkers: {} } };
  }
  if (!isHandoffEpochMap(value.census?.hosts) || !isHandoffEpochMap(value.census?.pendingMarkers)
    || (value.census?.settledMarkers !== undefined && !isHandoffEpochMap(value.census.settledMarkers))
    || (value.census?.markerKeys !== undefined && !isHandoffEpochMap(value.census.markerKeys))) {
    throw new Error("the saved host census is unreadable");
  }
  const predecessor = value.predecessor === null ? null : release(value.predecessor);
  if (value.fenced && predecessor?.hotStateBackend === HOT_STATE_BACKEND && predecessor.revision !== candidate.revision
    && value.fenceEpoch === undefined) throw new Error("the saved host census has no promotion epoch");
  return { ...value, predecessor };
}

async function verifyViewer(
  candidate: ViewerReleaseIdentity,
  endpoint: string,
  expectedAssetsEndpoint?: string,
  reportPhase?: (phase: string) => void,
  restartBudgetMs?: number,
  assertRestored?: () => void,
  requireServingActivation = false,
): Promise<ViewerHealthEvidence> {
  const evidence = await waitForViewerReadiness({
    endpoint,
    inspect: async () => {
      assertRestored?.();
      const state = await containerState(candidate.container);
      assertRestored?.();
      return state;
    },
    probe: async () => {
      const health = await probeRoutes(candidate, endpoint, expectedAssetsEndpoint, reportPhase, requireServingActivation);
      assertRestored?.();
      return health;
    },
    ...(expectedAssetsEndpoint ? {
      // The host bounds the entire verify-promoted action, including MCP
      // retries. Individual probes can keep retrying while startup progresses.
      timeoutMs: null,
    } : {}),
    ...(restartBudgetMs === undefined ? {} : { timeoutMs: restartBudgetMs, awaitRestart: true }),
  });
  if (evidence.ok) return evidence;
  const containerLog = await candidateContainerLog(candidate.container);
  return containerLog.length > 0 ? { ...evidence, containerLog } : evidence;
}

export function mcpProbeEnvironment(
  endpoint: string,
  deployTarget: string,
  env: NodeJS.ProcessEnv = process.env,
  token: string | null = null,
): Record<string, string> {
  /* An empty endpoint would leave the probe's control reads on the binding's
     fixed-port fallback, which addresses the deployed Viewer rather than the
     candidate. That is a named refusal, never a silent retarget (#790). The
     probe refuses on the same rule, so both ends read one definition of it. */
  const controlUrl = probeControlUrl(endpoint);
  if (!controlUrl) {
    throw new Error("candidate MCP probe requires the candidate's own control endpoint");
  }
  return {
    ...Object.fromEntries(Object.entries(withoutUnsupportedApiCredentials(env))
      .filter((entry): entry is [string, string] => typeof entry[1] === "string")),
    LLV_VIEWER_DEPLOY_TARGET: deployTarget,
    // Candidate health must exercise the candidate's web/runtime client. The
    // stable listener still serves the previous generation before promotion.
    LLV_VIEWER_CONTROL_URL: controlUrl,
    /* The probed Viewer authenticates every connection when a token is
       configured (#1496), and the release state still names the incumbent, so
       the probe carries the credential of the endpoint it was pinned to rather
       than resolving one for a Viewer it is not grading (#1511). */
    ...(token ? { [VIEWER_CONTROL_TOKEN_ENV]: token } : {}),
  };
}

/**
 * #1254: the candidate image's runtime host, exercised before promotion.
 *
 * The runtime host runs under the same Bun as the Viewer, owns the stable
 * listener, and performs the release succession. Verifying only the Viewer is
 * what let a runtime the host could not survive reach production. The
 * rehearsal runs inside a throwaway container from the candidate image, so it
 * exercises exactly the interpreter that would be promoted and can reach
 * neither the live state directory nor the live listener.
 *
 * A rehearsal that cannot run at all is a failed gate, not a skipped one.
 */
async function rehearseCandidateRuntimeHost(
  candidate: ViewerReleaseIdentity,
  reportPhase?: (phase: string) => void,
): Promise<ViewerRuntimeHostHealthEvidence> {
  reportPhase?.("rehearsing the candidate runtime host");
  const { stdout, stderr } = await commandResult(runtimeHostRehearsalDockerArgs(candidate.image));
  try {
    return parseRuntimeHostRehearsalReport(`${stdout}\n${stderr}`);
  } catch (error) {
    return {
      checkedAt: new Date().toISOString(),
      runtime: "unknown",
      succession: { predecessorReadyMs: 0, successorTookOverMs: 0, completed: false },
      listener: { windowMs: 0, polls: 0, answered: 0, abandoned: 0 },
      socket: { polls: 0, answered: 0, abandoned: 0 },
      ok: false,
      detail: `the candidate runtime-host rehearsal did not report: ${error instanceof Error ? error.message : String(error)}`,
      log: stderr.split("\n").filter(Boolean).slice(-20),
    };
  }
}

/** How long the in-container performance gate may take: seeding, both
    releases, the handover and eight browser views of the production build. */
const CANDIDATE_PERFORMANCE_TIMEOUT_MS = 480_000;

/** The candidate's gate image, only when it was built from the candidate's own
    revision; anything else is no gate image at all. */
async function candidateGateImage(candidate: ViewerReleaseIdentity): Promise<string | null> {
  const image = candidateGateImageName(candidate.image);
  try {
    const revision = await command(["docker", "image", "inspect", "--format", "{{ index .Config.Labels \"dev.live-log-viewer.revision\" }}", image], { timeoutMs: PROBE_TIMEOUT_MS });
    return revision.trim() === candidate.revision ? image : null;
  } catch {
    return null;
  }
}

async function candidateImageBinding(image: string): Promise<{ id: string; revision: string; tree: string }> {
  const output = await command(["docker", "image", "inspect", "--format",
    '{{.Id}} {{index .Config.Labels "dev.live-log-viewer.revision"}} {{index .Config.Labels "dev.live-log-viewer.tree"}}', image],
    { timeoutMs: PROBE_TIMEOUT_MS });
  const [id, revision, tree] = output.split(/\s+/);
  if (!id || !/^sha256:[a-f0-9]{64}$/.test(id) || !revision || !tree) throw new Error("candidate image identity is unreadable");
  return { id, revision, tree };
}

/** The gate's image never outlives its candidate. */
async function removeCandidateGateImage(image: string): Promise<void> {
  try { await command(["docker", "image", "rm", candidateGateImageName(image)]); } catch { /* never built, or already removed */ }
}

/**
 * #2761: the candidate's registry and projection performance, measured before
 * promotion against thirty thousand rows of synthetic retained history, inside
 * a throwaway container from the candidate image. A release that answered
 * every probe still timed out the board's projection in production, because
 * the probes ran against an empty registry. A gate that cannot run, or a
 * report that cannot be read, refuses the candidate.
 */
export async function measureCandidatePerformance(
  candidate: ViewerReleaseIdentity,
  reportPhase?: (phase: string) => void,
): Promise<CandidatePerformanceEvidence> {
  reportPhase?.("measuring the candidate against retained registry history");
  /* A revision without the gate's stage runs in its own image, where no
     browser is found and the board is never measured: a refusal. */
  const gateImage = await candidateGateImage(candidate) ?? candidate.image;
  let stdout = "";
  let stderr = "";
  try {
    const deadline = performance.now() + CANDIDATE_PERFORMANCE_TIMEOUT_MS;
    let last: CandidatePerformanceEvidence | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      const left = () => Math.max(0, Math.floor(deadline - performance.now()));
      if (left() <= 0) break;
      if (candidate.artifactEvidence !== undefined && !await awaitCandidateLoadPreflight(Math.min(120_000, left()))) break;
      const name = `delegatus-legacy-gate-${randomUUID()}`;
      const options = candidate.artifactEvidence === undefined ? [] : ["--name", name];
      const run = await commandResult(candidatePerformanceDockerArgs(gateImage, options), { timeoutMs: left() });
      ({ stdout, stderr } = run);
      if (run.code !== 0 && stderr.includes("timed out after") && options.length) {
        await commandResult(["docker", "container", "rm", "--force", name], { timeoutMs: 2_000 }).catch(() => undefined);
      }
      last = parseCandidatePerformanceReport(`${stdout}\n${stderr}`);
      // A pre-workflow image cannot report load. Its full correctness gate
      // still applies when an operator explicitly deploys that old revision.
      if (!last.load || !candidateLoadSignals(last.load, "local").length
        || candidateArtifactAttemptBreaches(last).some(({ kind }) => kind === "state" || kind === "scenario")) return last;
    }
    return {
      ...(last ?? { checkedAt: new Date().toISOString(), runtime: "unknown", bounds: CANDIDATE_PERFORMANCE_BOUNDS, measurements: null }),
      breaches: [], ok: false,
      detail: `local performance measurement inconclusive: ${last ? candidateLoadSignals(last.load, "local").join(", ") : "CPU pressure did not clear before measurement"}`,
    };
  } catch (error) {
    return {
      checkedAt: new Date().toISOString(),
      runtime: "unknown",
      bounds: CANDIDATE_PERFORMANCE_BOUNDS,
      measurements: null,
      breaches: [],
      ok: false,
      detail: `the candidate performance gate did not report: ${error instanceof Error ? error.message : String(error)}`,
      log: stderr.split("\n").filter(Boolean).slice(-20),
    };
  } finally {
    await removeCandidateGateImage(candidate.image);
  }
}

/** The candidate verdict once the Viewer and MCP probes passed: both halves of
    the image rehearsal must pass. Exported for the gate's own tests. */
export function candidateRehearsalVerdict(
  runtimeHost: ViewerRuntimeHostHealthEvidence,
  performance: CandidatePerformanceEvidence | null,
): { ok: boolean; detail?: string } {
  if (!runtimeHost.ok) return { ok: false, detail: runtimeHost.detail ?? "candidate runtime-host gate failed" };
  if (!performance) return { ok: false, detail: "candidate performance gate did not run" };
  return performance.ok ? { ok: true } : { ok: false, detail: candidatePerformanceDetail(performance) };
}

const PROVISIONING_TIMEOUT_MS = 100_000;
const PROVISIONING_OUTPUT_LINES = 3;
const PROVISIONING_OUTPUT_CHARS = 120;

type ProvisioningRehearsal =
  | { ok: true; workerEntry: string; runtime: string; readyFrame: true }
  | { ok: false; detail: string };

function provisioningExcerpt(text: string): string {
  const redacted = text
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"'\\]+/gi, "[redacted-url]")
    // Replace complete JSON quoted path values, including escaped quotes,
    // without consuming the surrounding JSON delimiters.
    .replace(/"((?:\\.|[^"\\])*)"/g, (quoted, value: string) =>
      /^\/(?:home|Users|root|tmp|var|private|opt)\//.test(value.replace(/\\(["\\])/g, "$1"))
        ? '"[redacted-path]"' : quoted)
    // Log paths commonly contain spaces and are not quoted. Consume the
    // remainder of that path token before clipping the diagnostic.
    .replace(/\/(?:home|Users|root|tmp|var\/folders|private\/var|opt)\/[^\r\n"'<>|,;]*/g, "[redacted-path]")
    .replace(/\b(?:getaddrinfo\s+)?(?:ENOTFOUND|EAI_AGAIN)\s+[^\s,;]+/gi, match => `${match.slice(0, match.lastIndexOf(" "))} [redacted-host]`)
    .replace(/\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?!js\b)[a-z]{2,}\b/gi, "[redacted-host]");
  const safe = redactMonitorText(redacted);
  return safe.length <= PROVISIONING_OUTPUT_CHARS
    ? safe : `${safe.slice(0, PROVISIONING_OUTPUT_CHARS - 1)}…`;
}

function provisioningFailure(reason: string): Extract<ProvisioningRehearsal, { ok: false }> {
  return { ok: false, detail: `candidate provisioning rehearsal: ${reason}` };
}

function provisioningOutputTail(output: string): string {
  return output.split("\n").filter(line => line.trim()).slice(-PROVISIONING_OUTPUT_LINES)
    .map(provisioningExcerpt).join(" | ") || "(empty)";
}

function provisioningMismatch(field: string, expected: string, actual: unknown, timedOut = false): Extract<ProvisioningRehearsal, { ok: false }> {
  let observed: string;
  try {
    const clean = (value: unknown, depth = 0): unknown => {
      if (typeof value === "string") return provisioningExcerpt(value);
      if (depth > 8) return "[depth limited]";
      if (Array.isArray(value)) return value.slice(0, 40).map(item => clean(item, depth + 1));
      if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).slice(0, 40)
        .map(([key, item]) => [provisioningExcerpt(key), clean(item, depth + 1)]));
      return value;
    };
    const serialized = JSON.stringify(clean(actual)) ?? String(actual);
    observed = serialized.length <= PROVISIONING_OUTPUT_CHARS
      ? serialized : `${serialized.slice(0, PROVISIONING_OUTPUT_CHARS - 1)}…`;
  }
  catch { observed = provisioningExcerpt(String(actual)); }
  const timeout = timedOut ? `timed out after ${PROVISIONING_TIMEOUT_MS / 1_000}s | ` : "";
  return provisioningFailure(`${timeout}${field} expected ${expected}, got ${observed}`);
}

async function rehearseCandidateProvisioning(candidate: ViewerReleaseIdentity): Promise<ProvisioningRehearsal> {
  const { code, stdout, stderr, timedOut } = await commandResult(["docker", "run", "--rm", "--network", "none",
    "--entrypoint", "/usr/local/bin/bun-container", candidate.image, "--no-env-file", "scripts/verify-provisioning-release.mjs"],
  { timeoutMs: PROVISIONING_TIMEOUT_MS });
  const output = () => `stdout: ${provisioningOutputTail(stdout)} | stderr: ${provisioningOutputTail(stderr)}`;
  if (code !== 0) {
    const reason = timedOut ? `timed out after ${PROVISIONING_TIMEOUT_MS / 1_000}s` : `exited with code ${code}`;
    return provisioningFailure(`${reason} | ${output()}`);
  }
  const timeout = timedOut ? `timed out after ${PROVISIONING_TIMEOUT_MS / 1_000}s | ` : "";
  const prefix = "provisioning-release ";
  const line = stdout.split("\n").findLast(line => line.startsWith(prefix));
  if (!line) return provisioningFailure(`${timeout}missing the provisioning-release report line | ${output()}`);
  let report: Record<string, unknown> | null;
  try {
    report = JSON.parse(line.slice(prefix.length));
  } catch (error) {
    return provisioningFailure(`${timeout}invalid provisioning-release report JSON: ${provisioningExcerpt(String(error))}`);
  }
  if (report === null) return provisioningFailure(`${timeout}invalid provisioning-release report: got null`);
  const { workerEntry, runtime, readyFrame, graph } = report;
  const expectedEntry = ".next/server/provision-toolchain-worker.js";
  const expectedRuntime = "bun-container";
  if (workerEntry !== expectedEntry) return provisioningMismatch("workerEntry", JSON.stringify(expectedEntry), workerEntry, timedOut);
  if (runtime !== expectedRuntime) return provisioningMismatch("runtime", JSON.stringify(expectedRuntime), runtime, timedOut);
  if (readyFrame !== true) return provisioningMismatch("readyFrame", "true", readyFrame, timedOut);
  if (typeof graph !== "string" || !/^[a-f0-9]{64}$/.test(graph))
    return provisioningMismatch("graph", "64 lowercase hexadecimal characters", graph, timedOut);
  return { ok: true, workerEntry, runtime, readyFrame };
}

async function verifyArtifactCandidate(
  candidate: ViewerReleaseIdentity, bootstrap: boolean, reportPhase?: (phase: string) => void,
): Promise<Pick<ViewerHealthEvidence, "artifactPerformance" | "localChecks" | "retry" | "ok" | "detail">> {
  const localChecks: NonNullable<ViewerHealthEvidence["localChecks"]> = { readiness: { ok: true } };
  let artifactPerformance: ViewerHealthEvidence["artifactPerformance"];
  try {
    const stored = JSON.parse(fs.readFileSync(artifactFile(candidate.container), "utf8")) as { candidateImage: string; evidence: unknown };
    const image = await candidateImageBinding(candidate.image);
    const tree = await mirrorTree(candidate.revision);
    if (image.revision !== candidate.revision || image.tree !== tree || image.id !== stored.candidateImage) {
      throw new Error("the candidate image no longer matches its recorded build identity");
    }
    const verdict = candidateArtifactVerdict(parseCandidateArtifactEvidence(JSON.stringify(stored.evidence)), { revision: candidate.revision, tree });
    if (verdict.state !== "pass") throw new Error(verdict.detail);
    const envelope = verdict.evidence;
    artifactPerformance = {
      expected: true, revision: candidate.revision, tree, candidateImage: image.id,
      measuredImage: envelope.artifact.image.id, scenarioVersion: envelope.scenario.version, producerRunId: envelope.producer.runId,
      notes: verdict.notes,
    };
  } catch (error) {
    const cause = (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "the saved envelope is missing" : error instanceof Error ? error.message : "the saved envelope is invalid";
    return { ok: false, detail: `artifact evidence could not be verified: ${cause}; retry the deployment to rebuild the candidate`, localChecks };
  }
  reportPhase?.("checking rollback availability");
  let previous: ViewerReleaseIdentity | null = null;
  try {
    previous = bootstrap ? null : await preflightCandidateRollback();
    localChecks.rollback = previous ? { ok: true } : { ok: true, detail: "bootstrap keeps the legacy release available until publication" };
  } catch (error) {
    const detail = `rollback unavailable: ${error instanceof Error ? error.message : "preflight failed"}`;
    return { artifactPerformance, localChecks: { ...localChecks, rollback: { ok: false, detail } }, ok: false, detail };
  }
  reportPhase?.("rehearsing the candidate on a copy of local state");
  const rehearsalRoot = candidateRehearsalDirectory(candidate.container);
  fs.rmSync(rehearsalRoot, { recursive: true, force: true });
  fs.mkdirSync(rehearsalRoot, { mode: 0o700 });
  const baseline = await candidateRehearsalBaseline(previous, mirrorEntry);
  if (baseline.state === "unavailable") {
    const detail = `local performance measurement inconclusive: serving release baseline could not be read (${baseline.detail}); retry the deployment`;
    return { artifactPerformance, localChecks, ok: false, detail, retry: retryCandidate("candidate-rehearsal") };
  }
  const rehearsal = await measureLocalCandidateState({
    state: stateDir, directory: rehearsalRoot, candidate: { image: candidate.image, registryMode: rehearsalRegistryMode(candidate) },
    previous: baseline.state === "read" && baseline.previous
      ? { image: baseline.previous.image, registryMode: rehearsalRegistryMode(baseline.previous) } : null,
    deadline: bootstrap ? performance.now() + 420_000 : adapterActionStarted + hostActionDeadlineMs() - 5_000,
    command: commandResult,
  }).finally(() => fs.rmSync(rehearsalRoot, { recursive: true, force: true }));
  localChecks.storage = rehearsal.storage;
  localChecks.board = rehearsal.board;
  localChecks.timing = rehearsal.timing;
  localChecks.rehearsal = { attempts: rehearsal.attempts, copyCpuSeconds: rehearsal.copyCpuSeconds };
  const failure = [rehearsal.storage, rehearsal.board, rehearsal.timing].find(check => check?.ok === false);
  return {
    artifactPerformance, localChecks, ok: !failure,
    ...(failure ? { detail: failure.detail ?? "local candidate rehearsal failed" } : {}),
    ...(rehearsal.retryable ? { retry: retryCandidate("candidate-rehearsal") } : {}),
  };
}

async function verify(
  candidate: ViewerReleaseIdentity,
  endpoint: string,
  options: {
    expectedAssetsEndpoint?: string;
    healthProbeCapability?: string;
    healthProbeAdmissions?: McpHealthProbeAdmissionConsumer;
    reportPhase?: (phase: string) => void;
    bootstrap?: boolean;
  } = {},
): Promise<ViewerHealthEvidence> {
  const viewer = await verifyViewer(candidate, endpoint, options.expectedAssetsEndpoint, options.reportPhase);
  if (!viewer.ok) return { ...viewer, localChecks: { ...viewer.localChecks, readiness: { ok: false, detail: viewer.detail } } };
  if (!candidate.mcpRuntime || candidate.mcpRuntime.source !== "managed") {
    const detail = "candidate MCP runtime identity is missing";
    return { ...viewer, ok: false, detail, localChecks: { ...viewer.localChecks, readiness: { ok: false, detail } } };
  }
  const promoted = options.expectedAssetsEndpoint !== undefined;
  const probeTarget = promoted
    ? targetFile
    : path.join(stateDir, `mcp-candidate-probe-${candidate.mcpRuntime.releaseId}.json`);
  if (!promoted) writeReleaseTarget(probeTarget, candidate);
  const probeEnvironment = mcpProbeEnvironment(endpoint, probeTarget, process.env, serviceToken(candidate));
  const mcpRuntime = await probeMcpRuntime({
    command: process.execPath,
    args: [path.join(mcpRuntimeRoot, "bin", "mcp-server.mjs")],
    cwd: mcpRuntimeRoot,
    env: probeEnvironment,
    runtime: candidate.mcpRuntime,
    ...(options.healthProbeCapability ? { healthProbeCapability: options.healthProbeCapability } : {}),
    ...(options.healthProbeAdmissions ? { healthProbeAdmissions: options.healthProbeAdmissions } : {}),
  });
  if (!promoted) {
    fs.rmSync(probeTarget, { force: true });
    const state = fs.openSync(stateDir, "r");
    try { fs.fsyncSync(state); } finally { fs.closeSync(state); }
  }
  if (!mcpRuntime.ok) {
    const detail = mcpRuntime.detail ?? "MCP runtime health gate failed";
    return { ...viewer, mcpRuntime, ok: false, detail, localChecks: { ...viewer.localChecks, readiness: { ok: false, detail } } };
  }
  /* The promoted check reads the release that is already serving; the host
     rehearsal belongs to the candidate, before anything is switched. */
  if (promoted) return { ...viewer, mcpRuntime };
  const runtimeHost = await rehearseCandidateRuntimeHost(candidate, options.reportPhase);
  if (runtimeHost.ok) options.reportPhase?.("rehearsing candidate pipeline provisioning");
  const provisioning = runtimeHost.ok ? await rehearseCandidateProvisioning(candidate).catch((error: unknown) =>
    provisioningFailure(`could not run: ${provisioningExcerpt(error instanceof Error ? error.message : String(error))}`)) : null;
  if (provisioning?.ok === false) {
    const { detail } = provisioning;
    return { ...viewer, mcpRuntime, runtimeHost, provisioning: { ok: false }, ok: false, detail, localChecks: { readiness: { ok: false, detail } } };
  }
  if (runtimeHost.ok && candidate.artifactEvidence === true) {
    return { ...viewer, mcpRuntime, runtimeHost, ...(provisioning ? { provisioning } : {}),
      ...await verifyArtifactCandidate(candidate, options.bootstrap ?? false, options.reportPhase) };
  }
  const performance = runtimeHost.ok ? await measureCandidatePerformance(candidate, options.reportPhase) : null;
  const verdict = candidateRehearsalVerdict(runtimeHost, performance);
  return {
    ...viewer,
    mcpRuntime,
    runtimeHost,
    ...(provisioning ? { provisioning } : {}),
    ...(performance ? { performance } : {}),
    ...(candidate.artifactEvidence === false ? { artifactPerformance: { expected: false } as const } : {}),
    ...(performance?.detail?.startsWith("local performance measurement inconclusive:") ? { retry: retryCandidate("candidate-rehearsal") } : {}),
    localChecks: { readiness: { ok: runtimeHost.ok, ...(runtimeHost.detail ? { detail: runtimeHost.detail } : {}) } },
    ok: verdict.ok,
    ...(verdict.detail ? { detail: verdict.detail } : {}),
  };
}

function readTarget(): ViewerReleaseIdentity {
  return release(JSON.parse(fs.readFileSync(targetFile, "utf8")));
}

function releasesEqual(left: ViewerReleaseIdentity, right: ViewerReleaseIdentity): boolean {
  return left.image === right.image
    && left.container === right.container
    && left.endpoint === right.endpoint
    && left.revision === right.revision;
}

function readCurrentRelease(): ViewerReleaseIdentity | null {
  let raw: string;
  try {
    raw = fs.readFileSync(targetFile, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error("current release target is unreadable", { cause: error });
  }
  try {
    return release(JSON.parse(raw));
  } catch (error) {
    throw new Error("current release target is invalid", { cause: error });
  }
}

interface ViewerReleaseSwitchIntent {
  schemaVersion: 1;
  action: "activate" | "restore";
  restoringAuthority?: HotStateAuthority | null;
  previousTarget: ViewerReleaseIdentity | null;
  previousAuthority: HotStateAuthority | null;
  target: ViewerReleaseIdentity;
  recordedAt: string;
}

function checkpointFromIntent(value: unknown): HotStateAuthority["checkpoint"] | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Viewer release switch intent is invalid");
  const checkpoint = value as { acknowledgedAt?: unknown; provisioningStopped?: unknown; revisions?: Record<string, unknown> };
  const revisions = checkpoint.revisions;
  const numbers = revisions
    ? [revisions.flows, revisions.pipelines, revisions.pipelinesArchive, revisions.workflows]
    : [];
  if (typeof checkpoint.acknowledgedAt !== "string"
    || (checkpoint.provisioningStopped !== undefined && checkpoint.provisioningStopped !== true)
    || numbers.length !== 4
    || numbers.some((revision) => !Number.isInteger(revision) || (revision as number) < 0)) {
    throw new Error("Viewer release switch intent is invalid");
  }
  return value as HotStateAuthority["checkpoint"];
}

function authorityFromIntent(value: unknown): HotStateAuthority | null {
  if (value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Viewer release switch intent is invalid");
  const authority = value as Partial<HotStateAuthority>;
  if (authority.schemaVersion !== 1
    || !Number.isInteger(authority.epoch)
    || (authority.epoch ?? 0) < 1
    || !["legacy", "preparing", "sqlite", "fencing"].includes(String(authority.mode))
    || (authority.releaseRevision !== null
      && (typeof authority.releaseRevision !== "string" || !/^[0-9a-f]{40}$/.test(authority.releaseRevision)))
    || typeof authority.updatedAt !== "string"
    || (authority.activationReadyAt !== undefined && typeof authority.activationReadyAt !== "string")
    || (authority.releaseReadyAt !== undefined && typeof authority.releaseReadyAt !== "string")
    || (authority.releaseReadyAt !== undefined && authority.activationReadyAt === undefined)) {
    throw new Error("Viewer release switch intent is invalid");
  }
  return {
    ...(authority as HotStateAuthority),
    ...(checkpointFromIntent(authority.checkpoint) ? { checkpoint: checkpointFromIntent(authority.checkpoint) } : {}),
  };
}

function readReleaseSwitchIntent(): ViewerReleaseSwitchIntent | null {
  let value: unknown;
  try { value = JSON.parse(fs.readFileSync(releaseSwitchIntentFile, "utf8")) as unknown; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error("Viewer release switch intent is unreadable", { cause: error });
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Viewer release switch intent is invalid");
  const intent = value as Record<string, unknown>;
  if (intent.schemaVersion !== 1
    || (intent.action !== "activate" && intent.action !== "restore")
    || typeof intent.recordedAt !== "string") throw new Error("Viewer release switch intent is invalid");
  return {
    schemaVersion: 1,
    action: intent.action,
    previousTarget: intent.previousTarget === null ? null : release(intent.previousTarget),
    previousAuthority: authorityFromIntent(intent.previousAuthority),
    ...(intent.restoringAuthority === undefined ? {} : { restoringAuthority: authorityFromIntent(intent.restoringAuthority) }),
    target: release(intent.target),
    recordedAt: intent.recordedAt,
  };
}

function sameAuthority(left: HotStateAuthority | null, right: HotStateAuthority | null): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function targetMatches(left: ViewerReleaseIdentity | null, right: ViewerReleaseIdentity | null): boolean {
  if (left === null || right === null) return left === right;
  return releasesEqual(left, right);
}

function expectedTransitionAuthority(intent: ViewerReleaseSwitchIntent, authority: HotStateAuthority | null): boolean {
  if (!authority) return false;
  const expectedMode = intent.action === "restore"
    ? intent.target.hotStateBackend === HOT_STATE_BACKEND ? "sqlite" : "legacy"
    : intent.target.hotStateBackend === HOT_STATE_BACKEND
      ? intent.previousAuthority?.mode === "sqlite"
        || (intent.previousAuthority?.mode === "fencing" && !!intent.previousAuthority.checkpoint) ? "sqlite" : "preparing"
      : "legacy";
  return authority.epoch === (intent.previousAuthority?.epoch ?? 0) + 1
    && authority.mode === expectedMode
    && authority.releaseRevision === intent.target.revision;
}

function authorityServesTarget(authority: HotStateAuthority | null, target: ViewerReleaseIdentity): boolean {
  return authority?.releaseRevision === target.revision
    && (target.hotStateBackend === HOT_STATE_BACKEND
      ? authority.mode === "preparing" || authority.mode === "sqlite"
      : authority.mode === "legacy");
}

function censusRestoreIntent(intent: ViewerReleaseSwitchIntent): boolean {
  return intent.action === "activate" && intent.target.artifactEvidence === true
    && intent.previousTarget?.hotStateBackend === HOT_STATE_BACKEND
    && intent.previousAuthority?.mode === "fencing" && !!intent.previousAuthority.checkpoint
    && intent.previousAuthority.releaseRevision === intent.previousTarget.revision;
}

function restoreSwitchAuthority(intent: ViewerReleaseSwitchIntent, transition: HotStateAuthority) {
  return restoreHotStateAuthority(stateDir, intent.previousAuthority, transition, censusRestoreIntent(intent) ? next => {
    writeDurableJson(releaseSwitchIntentFile, { ...intent, restoringAuthority: next });
  } : undefined);
}

function recoverInterruptedReleaseSwitch(): void {
  const intent = readReleaseSwitchIntent();
  if (!intent) return;
  const currentTarget = readCurrentRelease();
  const currentAuthority = readHotStateAuthority(stateDir);
  if (targetMatches(currentTarget, intent.target)) {
    if (!authorityServesTarget(currentAuthority, intent.target)) {
      throw new Error("interrupted Viewer release switch target has mismatched hot-state authority");
    }
    removeDurableFile(releaseSwitchIntentFile);
    return;
  }
  if (!targetMatches(currentTarget, intent.previousTarget) || (censusRestoreIntent(intent)
    && JSON.stringify(currentTarget) !== JSON.stringify(intent.previousTarget))) {
    throw new Error("interrupted Viewer release switch conflicts with the durable target");
  }
  if (sameAuthority(currentAuthority, intent.previousAuthority)) {
    removeDurableFile(releaseSwitchIntentFile);
    return;
  }
  let restored = currentAuthority;
  if (!censusRestoreIntent(intent) || !intent.restoringAuthority || !sameAuthority(restored, intent.restoringAuthority)) {
    if (!expectedTransitionAuthority(intent, currentAuthority)) {
      throw new Error("interrupted Viewer release switch has unexpected hot-state authority");
    }
    restored = restoreSwitchAuthority(intent, currentAuthority!);
    if (!restored) throw new Error("interrupted Viewer release switch authority changed during recovery");
  }
  // A retry can enter through any adapter action. Save the reconciled epoch
  // before consuming the intent, including after a crash in recovery itself.
  if (censusRestoreIntent(intent)) {
    const previous = intent.previousAuthority!;
    if (restored?.mode !== "fencing" || restored.epoch !== previous.epoch + 2 || restored.releaseRevision !== previous.releaseRevision
      || JSON.stringify(restored.checkpoint) !== JSON.stringify(previous.checkpoint)
      || JSON.stringify(restored.activationOwner) !== JSON.stringify(previous.activationOwner)
      || restored.activationReadyAt !== previous.activationReadyAt || restored.releaseReadyAt !== previous.releaseReadyAt) {
      throw new Error("interrupted Viewer release switch restored a different checkpoint");
    }
    const saved = readHandoff(intent.target);
    if (saved?.fenced && saved.fenceEpoch === previous.epoch
      && JSON.stringify(saved.predecessor) === JSON.stringify(intent.previousTarget)) {
      // The witness belongs to the invalidated fence and cannot settle after
      // recovery. Retain it as a guard so the orphan shortcut cannot waive
      // this marker; the successor must adopt it or establish fresh evidence.
      writeDurableJson(handoffFile(intent.target.container), { ...saved, fenceEpoch: restored.epoch });
    }
  }
  removeDurableFile(releaseSwitchIntentFile);
}

function writeReleaseTarget(filename: string, target: ViewerReleaseIdentity): void {
  mcpRuntimeStore.publishReleaseTarget(filename, target);
}

function removeReleaseTarget(filename: string): void {
  try { fs.unlinkSync(filename); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return;
  }
  const directory = fs.openSync(path.dirname(filename), "r");
  try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
}

function switchTarget(
  target: ViewerReleaseIdentity,
  action: ViewerMcpRuntimePublicationEvidence["action"],
  fallbackRuntime?: ViewerMcpRuntimeIdentity,
  fence?: HotStateAuthority | null,
  phase?: (value: string) => void,
  expectedBoundary?: Pick<ViewerReleaseSwitchIntent, "previousTarget" | "previousAuthority">,
): { publication: ViewerMcpRuntimePublicationEvidence; authority: HotStateAuthority | null } {
  const runtime = target.mcpRuntime ?? fallbackRuntime;
  if (!runtime) throw new Error("release MCP runtime identity is missing");
  if (runtime.source === "managed" && runtime.revision !== target.revision) {
    throw new Error("release MCP runtime revision does not match the Viewer revision");
  }
  const currentTarget = readCurrentRelease();
  const previousAuthority = readHotStateAuthority(stateDir);
  const direction = action === "restore" ? "rollback" : "promotion";
  if (expectedBoundary) {
    if (JSON.stringify(currentTarget) !== JSON.stringify(expectedBoundary.previousTarget)) throw new Error(`${direction} target changed before ${action}`);
    if (!sameAuthority(previousAuthority, expectedBoundary.previousAuthority)) throw new Error(`${direction} authority changed before ${action}`);
  }
  const sameRelease = currentTarget?.revision === target.revision
    && currentTarget.endpoint === target.endpoint && authorityMatchesRelease(previousAuthority, target);
  if (!sameRelease && currentTarget?.hotStateBackend === HOT_STATE_BACKEND
    && currentTarget.revision !== target.revision
    && previousAuthority?.releaseRevision === currentTarget.revision
    && (previousAuthority.mode === "sqlite" || previousAuthority.mode === "fencing")
    && (fence?.mode !== "fencing" || fence.releaseRevision !== currentTarget.revision || !fence.checkpoint)) {
    throw new Error("the current provisioning controller has no acknowledged release fence; refusing the Viewer switch");
  }
  let transitionAuthority: HotStateAuthority | null = null;
  const intent: ViewerReleaseSwitchIntent | null = sameRelease
    ? null
    : {
        schemaVersion: 1,
        action,
        previousTarget: currentTarget,
        previousAuthority,
        target,
        recordedAt: new Date().toISOString(),
      };
  if (intent) {
    phase?.("recording the Viewer release switch intent");
    writeDurableJson(releaseSwitchIntentFile, intent);
  }
  let targetWriteAttempted = false;
  try {
    if (!sameRelease) {
      phase?.("publishing hot-state authority");
      if (action === "restore") {
        const restoresFencedRelease = fence?.mode === "fencing"
          && fence.releaseRevision === target.revision && !!fence.checkpoint;
        transitionAuthority = publishHotStateAuthority(
          stateDir,
          target.hotStateBackend === HOT_STATE_BACKEND ? "sqlite" : "legacy",
          target.revision,
          {
            expectedCurrent: previousAuthority,
            ...(fence?.checkpoint ? { checkpoint: fence.checkpoint } : {}),
            ...(restoresFencedRelease && fence.activationReadyAt ? { activationReadyAt: fence.activationReadyAt } : {}),
            ...(restoresFencedRelease && fence.releaseReadyAt ? { releaseReadyAt: fence.releaseReadyAt } : {}),
            ...(restoresFencedRelease && fence.activationOwner ? { activationOwner: fence.activationOwner } : {}),
          },
        );
      } else if (target.hotStateBackend === HOT_STATE_BACKEND) {
        const acknowledgedFence = fence?.mode === "fencing"
          && fence.releaseRevision === currentTarget?.revision && !!fence.checkpoint;
        const previousSqliteWriter = previousAuthority?.mode === "sqlite"
          && previousAuthority.releaseRevision === currentTarget?.revision;
        transitionAuthority = publishHotStateAuthority(stateDir,
          acknowledgedFence || previousSqliteWriter ? "sqlite" : "preparing", target.revision,
          { ...(acknowledgedFence ? { checkpoint: fence!.checkpoint } : {}), ...(expectedBoundary ? { expectedCurrent: previousAuthority } : {}) });
      } else if (target.hotStateBackend !== HOT_STATE_BACKEND) {
        transitionAuthority = publishHotStateAuthority(
          stateDir,
          "legacy",
          target.revision,
          { ...(fence?.checkpoint ? { checkpoint: fence.checkpoint } : {}), ...(expectedBoundary ? { expectedCurrent: previousAuthority } : {}) },
        );
      }
    }
    if (transitionAuthority
      && process.env.NODE_ENV === "test"
      && process.env.LLV_TEST_EXIT_AFTER_HOT_STATE_AUTHORITY === "1") process.exit(86);
    phase?.("publishing the Viewer release target");
    if (expectedBoundary) {
      if (!sameAuthority(readHotStateAuthority(stateDir), transitionAuthority ?? previousAuthority)) {
        throw new Error(`${direction} authority changed before target publication`);
      }
      if (JSON.stringify(readCurrentRelease()) !== JSON.stringify(currentTarget)) throw new Error(`${direction} target changed before publication`);
    }
    targetWriteAttempted = true;
    writeReleaseTarget(targetFile, target);
    if (intent) removeDurableFile(releaseSwitchIntentFile);
  } catch (error) {
    let restoreError: unknown = null;
    try {
      if (targetWriteAttempted) {
        if (currentTarget) writeReleaseTarget(targetFile, currentTarget);
        else removeReleaseTarget(targetFile);
      }
    } catch (failure) {
      restoreError = failure;
    }
    try {
      if (transitionAuthority && intent) {
        const restored = restoreSwitchAuthority(intent, transitionAuthority);
        if (!restored) throw new Error("hot-state authority changed before target restore");
      }
    } catch (failure) {
      restoreError ??= failure;
    }
    if (!restoreError && intent) {
      try {
        if (transitionAuthority && censusRestoreIntent(intent)) recoverInterruptedReleaseSwitch();
        else removeDurableFile(releaseSwitchIntentFile);
      }
      catch (failure) { restoreError = failure; }
    }
    if (restoreError) {
      const message = error instanceof Error ? error.message : "release target publication failed";
      const restoreMessage = restoreError instanceof Error ? restoreError.message : "handoff restore failed";
      throw new Error(`${message}; restore failed: ${restoreMessage}`);
    }
    throw error;
  }
  return {
    publication: {
      action,
      ...runtime,
      publishedAt: new Date().toISOString(),
      durable: true,
    },
    authority: transitionAuthority ?? previousAuthority,
  };
}

function authorityMatchesRelease(authority: HotStateAuthority | null, target: ViewerReleaseIdentity): boolean {
  return authority?.releaseRevision === target.revision
    && (target.hotStateBackend === HOT_STATE_BACKEND ? authority.mode === "sqlite" : authority.mode === "legacy");
}

// Keep a slice of publication for durable authority, intent and target writes.
const FENCE_PUBLICATION_RESERVE_MS = 15_000;
// The lease guardian may spend 1.5s on TERM and another 1s on KILL.
const CHECKPOINT_REAP_RESERVE_MS = 3_000;
const MIRROR_BUDGET_UNIT = 8 * 1024 * 1024;
const MISSING_MIRROR_BYTES = 15 * MIRROR_BUDGET_UNIT; // Rounded up from the observed four-mirror total.

function checkpointFenceDeadline(): number {
  const now = performance.now();
  const defaultDeadline = adapterAction === "rollback" ? ROLLBACK_ACTION_TIMEOUT_MS : PROMOTE_ACTION_TIMEOUT_MS;
  const hostBudget = hostActionDeadlineMs();
  const started = adapterAction === "promote" || adapterAction === "rollback" ? adapterActionStarted : now;
  const actionWindow = Math.min(hostBudget, defaultDeadline);
  // Quiescence may consume most of the former fixed publication window. Keep
  // the size-based mirror allowance available afterward, under the adapter's
  // absolute action deadline and its reserved publication tail.
  const actionDeadline = started + Math.max(0, actionWindow - FENCE_PUBLICATION_RESERVE_MS);
  const window = Math.min(1, hostBudget / defaultDeadline)
    * (PROMOTE_PUBLICATION_BUDGET_MS - FENCE_PUBLICATION_RESERVE_MS);
  const publicationDeadline = adapterAction === "rollback"
    // Standby readiness can spend its whole budget before fencing starts.
    ? Math.min(now + window, adapterActionStarted + hostBudget - Math.min(FENCE_PUBLICATION_RESERVE_MS, hostBudget / 10))
    : started + window;
  // Both bounds stay inside the host budget; the fence gets the later one.
  return Math.max(actionDeadline, publicationDeadline);
}

async function priorRollbackMirrorSizes() {
  const sizes: Partial<Record<keyof typeof CORE_ROLLBACK_MIRRORS, number>> = {};
  await Promise.all((Object.keys(CORE_ROLLBACK_MIRRORS) as Array<keyof typeof CORE_ROLLBACK_MIRRORS>).map(async collection => {
    try {
      const file = await fs.promises.lstat(path.join(stateDir, CORE_ROLLBACK_MIRRORS[collection]));
      if (file.isFile() && Number.isSafeInteger(file.size)) sizes[collection] = file.size;
    } catch { /* An unreadable or missing mirror contributes the measured default. */ }
  }));
  return sizes;
}

export async function preflightCandidateRollback(): Promise<ViewerReleaseIdentity> {
  const previous = readCurrentRelease();
  if (!previous) throw new Error("the serving release identity is missing");
  const image = await command(["docker", "image", "inspect", "--format", "{{.Id}}", previous.image], { timeoutMs: PROBE_TIMEOUT_MS })
    .catch(() => "");
  if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw new Error("the serving image is unavailable");
  const incumbent = await inspectRollbackIncumbent(previous);
  await checkRollbackBinding(previous, incumbent);
  if (!incumbent || previous.artifactEvidence === true) {
    const snapshot = fs.readFileSync(composeConfigFile(previous.container), "utf8");
    viewerComposeServiceFromConfig(snapshot);
  }
  const mirrors = Object.values(await priorRollbackMirrorSizes());
  const measured = mirrors.reduce((total, size) => total + size, 0);
  const needed = mirrors.length === Object.keys(CORE_ROLLBACK_MIRRORS).length ? measured : Math.max(MISSING_MIRROR_BYTES, measured);
  const disk = fs.statfsSync(stateDir);
  if (disk.bavail * disk.bsize < needed) throw new Error("there is insufficient state volume space for the rollback mirrors");
  const current = readCurrentRelease();
  if (!current || !releasesEqual(current, previous)) throw new Error("the serving release changed during preflight");
  return previous;
}

// Each deployment has a unique candidate name. Promotion and rollback can
// recover in fresh adapter processes, each with its own outgoing container.
function readManagedStop(file: string): {
  id: string; deadlineMs: number; refused: boolean; activation?: string; exitConfirmed?: true; restartAdmitted?: true; recreatedId?: string;
} | null {
  let saved: string;
  try { saved = fs.readFileSync(file, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return null;
  }
  const prior = JSON.parse(saved);
  if (typeof prior?.id !== "string" || !/^[a-f0-9]{64}$/.test(prior.id) || typeof prior.refused !== "boolean"
    || !Number.isSafeInteger(prior.deadlineMs) || prior.deadlineMs <= 0
    || (prior.activation !== undefined && (typeof prior.activation !== "string" || !/^[a-f0-9]{24}$/.test(prior.activation)))
    || (prior.exitConfirmed !== undefined && (prior.exitConfirmed !== true || prior.refused))
    || (prior.restartAdmitted !== undefined && (prior.restartAdmitted !== true || !prior.exitConfirmed))
    || (prior.recreatedId !== undefined && (!prior.restartAdmitted || typeof prior.recreatedId !== "string" || !/^[a-f0-9]{64}$/.test(prior.recreatedId)))) {
    throw new Error("managed Viewer stop receipt is invalid");
  }
  return prior;
}

function stopActivation(source: ViewerReleaseIdentity, owner: ProcessIdentity): string {
  return artifactKey(JSON.stringify([source.container, source.revision, owner.bootEpoch, owner.pid, owner.startIdentity]));
}

// A failed rollback can leave the same activation fenced under a later
// deployment ID. The new attempt inherits the original admission and clock.
function outstandingActivationStop(file: string, activation: string | undefined) {
  if (!activation) return null;
  const directory = path.dirname(file);
  if (!fs.statSync(directory, { throwIfNoEntry: false })) return null;
  for (const name of fs.readdirSync(directory)) {
    if (!/^[a-f0-9]{24}\.(promote|rollback)-stop\.json$/.test(name)) continue;
    const prior = readManagedStop(path.join(directory, name));
    if (prior?.activation === activation && !prior.refused && !prior.restartAdmitted && !prior.exitConfirmed) return prior;
  }
  return null;
}

/** Called under the stop admission lock, including when resuming a fence. */
function adoptStopReceipt(file: string, activation?: string) {
  const own = readManagedStop(file);
  if (own) return own;
  const prior = outstandingActivationStop(file, activation);
  if (prior) writeJsonDurably(file, prior);
  return prior;
}

/** A later rollback may need to recreate this slot. Keep positive exit
    evidence whether retirement was performed at the fence or at retention. */
function recordManagedExit(file: string, id: string): void {
  const stopped = readManagedStop(file);
  if (!stopped || stopped.id !== id || stopped.refused) throw new Error("managed stop admission changed before recording exit");
  if (!stopped.exitConfirmed) writeJsonDurably(file, { ...stopped, exitConfirmed: true });
}

function assertStoppedContainer(container: RollbackIncumbent | null, id: string): void {
  if (container?.id !== id || container.status !== "exited") throw new Error("managed Viewer stop has no matching exited container");
}

const MANAGED_STOP_BUDGET_MS = 30_000;
const stopClock = {
  wall: () => Date.now(), now: () => performance.now(), sleep: async (ms: number) => { await Bun.sleep(ms); },
};

function remainingStopBudget(deadlineMs: number, started: number, clock: typeof stopClock): number {
  const remaining = Math.floor(Math.min(deadlineMs - clock.wall(), MANAGED_STOP_BUDGET_MS - (clock.now() - started)));
  if (remaining <= 0) throw new Error("timed out waiting for Docker to confirm the managed Viewer stop");
  return remaining;
}

export async function stopManagedViewer(
  id: string,
  withinFence: (ceilingMs: number, step: string) => number,
  run = commandResult,
  receipt?: string,
  graceSeconds = 5,
  { activation, clock = stopClock }: { activation?: string; clock?: typeof stopClock } = {},
): Promise<void> {
  const started = clock.now();
  let deadlineMs = clock.wall() + MANAGED_STOP_BUDGET_MS;
  const budget = () => withinFence(Math.min(20_000, remainingStopBudget(deadlineMs, started, clock)), "managed Viewer stop");
  let preparing = false;
  let timeoutMs: number | null;
  try {
    timeoutMs = !receipt ? budget() : withFileTransactionAttempt(path.join(path.dirname(receipt), "managed-stop"), "managed Viewer stop admission is busy", () => {
      const prior = adoptStopReceipt(receipt, activation);
      if (prior) {
        if (prior.id !== id) throw new Error("managed Viewer stop identity changed");
        if (prior.refused) throw new Error("the managed Viewer stop was already refused");
        deadlineMs = prior.deadlineMs;
        return null;
      }
      budget();
      preparing = true;
      writeJsonDurably(receipt, { id, deadlineMs, refused: false, activation });
      return budget();
    });
  } catch (error) {
    // Rename can succeed before directory sync fails. Nothing has reached
    // Docker yet. Only withdraw the new receipt created by this attempt.
    if (preparing && receipt) removeDurableFile(receipt);
    throw error;
  }
  let stopDiagnostic: string | undefined;
  if (timeoutMs !== null) {
    // A held Viewer spends its full TERM grace before Docker reaps the shim.
    let launchFailed = false;
    let stop;
    try {
      // Both older --time and current --timeout clients support -t.
      stop = await run(["docker", "container", "stop", "-t", String(graceSeconds), id], {
        timeoutMs, onSpawnFailure: () => {
          launchFailed = true;
          if (receipt) removeDurableFile(receipt);
        },
      });
    } catch (error) {
      if (launchFailed) throw error;
      // A rejected pipe read after spawn is an uncertain reply, just like
      // a nonzero transport exit. Observe it in the same adapter attempt.
      stop = { code: -1, stdout: "", stderr: error instanceof Error ? error.message : "lost Docker stop response", timedOut: false };
    }
    if (!stop.timedOut && stop.code === 0) return;
    // A wrapper that could not exec the next command never reached Docker.
    // A Docker error with the same exit code alone is still ambiguous.
    if (!stop.timedOut && (stop.code === 126 || stop.code === 127) && !stop.stdout
      && (/^(?:setpriv: failed to execute (?:docker|\/bin\/sh)|(?:setsid|nsenter): failed to execute \/usr\/bin\/setpriv): [^\r\n]+$/.test(stop.stderr)
        || /^(?:\/bin\/)?sh: (?:line )?\d+: (?:exec: )?\/usr\/bin\/docker: (?:No such file or directory|not found|Permission denied)$/.test(stop.stderr))) {
      if (receipt) removeDurableFile(receipt);
      throw new Error(stop.stderr.slice(0, 1000));
    }
    // A nonzero CLI exit can follow acceptance by dockerd. Unknown replies
    // remain outstanding. Only explicit denials let the writer resume.
    const diagnostics = stop.stderr.trim().split(/\r?\n/);
    const refusal = diagnostics.pop() ?? "";
    const refused = !stop.timedOut && stop.code > 0 && stop.code < 128
      && diagnostics.every(line => /^(?:warning:|time="[^"]+" level=warning )/i.test(line)
        || line === "Flag --time has been deprecated, use --timeout instead")
      && /^(?:stop refused|permission denied|error response from daemon: (?:cannot stop container: [^:\n]+: )?(?:permission denied|operation not permitted|access denied|authorization denied|forbidden|stop refused))\b/i.test(refusal);
    if (refused) {
      if (receipt) writeJsonDurably(receipt, { id, deadlineMs, refused: true, activation });
      throw new Error((stop.stderr || "docker container stop failed").slice(0, 1000));
    }
    stopDiagnostic = redactMonitorText(stop.stderr.trim() || `docker stop exited ${stop.code}`).slice(0, 220);
  }
  // An early disconnect leaves most of the stop budget for observation.
  try { await waitForManagedStop(id, deadlineMs, withinFence, run, started, clock); }
  catch (error) {
    if (!stopDiagnostic) throw error;
    const observation = error instanceof Error ? redactMonitorText(error.message) : "stop confirmation failed";
    throw new Error(`${stopDiagnostic}. ${observation.slice(0, 240)}`, { cause: error });
  }
}

// A CLI timeout or interrupted attempt leaves the Docker request uncertain.
// The caller still checks the fence, container and owner after this read.
async function waitForManagedStop(
  id: string, deadlineMs: number, withinFence: (ceilingMs: number, step: string) => number, run = commandResult, started = performance.now(),
  clock = stopClock,
): Promise<void> {
  reportAdapterPhase(adapterAction, "waiting for Docker to confirm the managed Viewer stop");
  const remaining = remainingStopBudget(deadlineMs, started, clock);
  const windowMs = withinFence(remaining, "managed Viewer stop confirmation");
  const until = clock.now() + windowMs;
  // The wait stream itself can hang after teardown. Leave one inspection
  // within this same window, including when resuming a short deadline.
  const timeoutMs = windowMs - Math.min(PROBE_TIMEOUT_MS, Math.floor(windowMs / 2));
  let wait;
  try { wait = await run(["docker", "container", "wait", id], { timeoutMs }); }
  catch (error) {
    wait = { code: -1, timedOut: false, stderr: error instanceof Error ? error.message : "lost Docker wait reply" };
  }
  if (!wait.timedOut && wait.code === 0) return;
  // A broken wait connection says nothing about whether teardown is still
  // in progress. Observe the same ID within the original wait window. The
  // caller still checks name, writer death and the release fence.
  const refused = (message: string) => /wait refused|permission denied|operation not permitted|access denied|authorization denied|forbidden|no such (container|object)/i.test(message);
  if (refused(wait.stderr)) throw new Error(wait.stderr.slice(0, 220));
  const failure = wait.timedOut ? "timed out waiting for Docker to confirm the managed Viewer stop"
    : (wait.stderr || "docker container wait failed").slice(0, 220);
  const left = () => Math.floor(Math.min(deadlineMs - clock.wall(), until - clock.now(), MANAGED_STOP_BUDGET_MS - (clock.now() - started)));
  for (let ms = left(); ms > 0; ms = left()) {
    const budget = withinFence(Math.min(PROBE_TIMEOUT_MS, ms), "managed Viewer exit inspection");
    const observed = await run(["docker", "container", "inspect", "--format", "{{.Id}} {{.State.Status}}", id],
      { timeoutMs: budget }).catch(() => null);
    if (observed?.code === 0 && !observed.timedOut) {
      const state = observed.stdout.trim();
      if (state === `${id} exited`) return;
      if (state !== `${id} running` && state !== `${id} restarting`) throw new Error(`${failure}. Managed Viewer exit identity is unverifiable`);
    } else if (observed && refused(observed.stderr)) {
      throw new Error(`${failure}. ${redactMonitorText(observed.stderr).slice(0, 200)}`);
    }
    await clock.sleep(Math.min(250, Math.max(0, left())));
  }
  throw new Error(`${failure}. Timed out observing the original container`);
}

function managedStopPath(source: ViewerReleaseIdentity): string | undefined {
  if (deploymentCandidate) return stopFile(deploymentCandidate, deploymentCandidate === source.container ? "rollback" : "promote");
}

function priorManagedStop(source: ViewerReleaseIdentity) {
  const file = managedStopPath(source);
  if (!file) return null;
  const prior = readManagedStop(file);
  if (prior) return prior;
  const authority = readHotStateAuthority(stateDir);
  return authority?.activationOwner && authority.releaseRevision === source.revision
    ? outstandingActivationStop(file, stopActivation(source, authority.activationOwner)) : null;
}

function stopOutstanding(source: ViewerReleaseIdentity): boolean {
  const stop = priorManagedStop(source);
  return !!stop && !stop.refused && !stop.restartAdmitted;
}

/** A later update can inherit a stop that finished after rollback gave up.
 * This only identifies the predecessor for promotion. It is never evidence
 * of a serving release, and the promotion must still settle the same fence. */
async function lateStoppedPredecessor(source: ViewerReleaseIdentity): Promise<boolean> {
  if (source.hotStateBackend !== HOT_STATE_BACKEND || !source.artifactEvidence) return false;
  const fence = readHotStateAuthority(stateDir);
  const owner = fence?.activationOwner;
  if (fence?.mode !== "fencing" || fence.releaseRevision !== source.revision
    || !owner?.startIdentity || !owner.bootEpoch || handoffProcessStatus(owner, processIdentityStatus) !== "dead"
    || (fence.retirementOwner && handoffProcessStatus(fence.retirementOwner, processIdentityStatus) !== "dead")) return false;
  const { activeLedgerDeployment } = await import("../src/lib/runtime/deploymentLedger");
  const active = activeLedgerDeployment(stateDir);
  if (active.state !== "ok" || active.value?.phase !== "candidate-health" || !active.value.candidate
    || active.value.candidate.revision !== active.value.revision || active.value.candidate.container === source.container) return false;
  const file = stopFile(active.value.candidate.container, "promote");
  const activation = stopActivation(source, owner);
  const stop = outstandingActivationStop(file, activation);
  if (!stop || artifactContainerId(source.container) !== stop.id) return false;
  const incumbent = await inspectRollbackIncumbent(source, PROBE_TIMEOUT_MS, undefined, source.container);
  const current = activeLedgerDeployment(stateDir);
  return incumbent?.id === stop.id && incumbent.status === "exited" && current.state === "ok"
    && current.value?.deploymentId === active.value.deploymentId && current.value.phase === "candidate-health"
    && sameAuthority(fence, readHotStateAuthority(stateDir)) && targetMatches(source, readCurrentRelease())
    && outstandingActivationStop(file, activation)?.id === stop.id;
}

/** Refusal is durable before the retiring adapter's finally runs. If it
 * exited in that gap, recover only its verified, still-serving activation. */
async function restoreRefusedRetirement(source: ViewerReleaseIdentity): Promise<boolean> {
  const fence = readHotStateAuthority(stateDir);
  if (fence?.mode !== "fencing" || fence.releaseRevision !== source.revision) return false;
  const file = managedStopPath(source);
  const stop = file && readManagedStop(file);
  if (!file || !stop || !stop.refused) return false;
  const owner = fence.activationOwner;
  if (!owner?.startIdentity || stop.activation !== stopActivation(source, owner)
    || (fence.retirementOwner && processIdentityStatus(fence.retirementOwner) !== "dead")) {
    throw new Error("refused stop does not identify an abandoned retirement");
  }
  const incumbent = await inspectRollbackIncumbent(source);
  if (!incumbent || incumbent.id !== stop.id || incumbent.status !== "running"
    || (source.artifactEvidence && artifactContainerId(source.container) !== incumbent.id)
    || await command(["docker", "container", "inspect", "--format", "{{.State.Pid}}", stop.id],
      { timeoutMs: PROBE_TIMEOUT_MS }) !== String(owner.pid)) {
    throw new Error("refused stop does not identify the serving Viewer");
  }
  const restored = restoreHotStateAuthority(stateDir, { ...fence, mode: "sqlite", checkpoint: undefined }, fence, () => {
    if (!targetMatches(readCurrentRelease(), source) || processIdentityStatus(owner) !== "alive"
      || JSON.stringify(readManagedStop(file)) !== JSON.stringify(stop)) throw new Error("refused retirement changed before recovery");
    resumeRetirementOwner(owner);
  });
  if (!restored) throw new Error("refused retirement fence changed before recovery");
  return true;
}

async function retireProvisioningSource(
  source: ViewerReleaseIdentity,
  request: HotStateAuthority,
  withinFence: (ceilingMs: number, step: string) => number,
): Promise<void> {
  const owner = request.activationOwner;
  if (!owner) throw new Error("the fenced Viewer has no recorded provisioning owner");
  const fenceStands = () => {
    const current = readHotStateAuthority(stateDir);
    return targetMatches(readCurrentRelease(), source)
      && current?.mode === "fencing" && current.epoch === request.epoch && current.releaseRevision === source.revision
      && JSON.stringify(current.activationOwner) === JSON.stringify(owner);
  };
  const stopWithinFence = (limit: number, step: string) => {
    if (!fenceStands()) throw new Error("managed Viewer stop lost its retirement fence");
    return withinFence(limit, step);
  };
  const file = managedStopPath(source);
  const activation = stopActivation(source, owner);
  const prior = file && priorManagedStop(source) && withFileTransactionAttempt(
    path.join(path.dirname(file), "managed-stop"), "managed Viewer stop admission is busy",
    () => adoptStopReceipt(file, activation),
  );
  if (file && prior) {
    if (prior.refused) throw new Error("the managed Viewer stop was already refused");
    // A dead owner alone cannot settle an interrupted Docker request. The
    // name must still resolve to the original container after Docker settles.
    const inspect = () => inspectRollbackIncumbent(source, stopWithinFence(PROBE_TIMEOUT_MS, "managed Viewer recovery"));
    let container = await inspect();
    if (!container && prior.exitConfirmed && !await containerExists(prior.id, stopWithinFence(PROBE_TIMEOUT_MS, "managed Viewer absence"))
      && fenceStands() && processIdentityStatus(owner) === "dead") return;
    if (container?.id !== prior.id) throw new Error("managed Viewer stop identity changed");
    if (container.status !== "exited") {
      await waitForManagedStop(prior.id, prior.deadlineMs, stopWithinFence);
      container = await inspect();
    }
    assertStoppedContainer(container, prior.id);
    if (!fenceStands() || processIdentityStatus(owner) !== "dead") throw new Error("the fenced provisioning controller has no verified exit");
    recordManagedExit(file, prior.id);
    return;
  }
  let stoppedId: string | undefined;
  await retireFencedManagedViewer(source, owner, {
    inspect: async container => {
      const result = await command(["docker", "container", "inspect", "--format",
        '{"id":{{json .Id}},"image":{{json .Config.Image}},"revision":{{json (index .Config.Labels "dev.live-log-viewer.revision")}},"managed":{{json (index .Config.Labels "dev.live-log-viewer.managed")}},"running":{{json .State.Running}}}', container], { timeoutMs: withinFence(2_000, "container inspection") });
      return JSON.parse(result) as ManagedContainerIdentity;
    },
    stop: async id => {
      await stopManagedViewer(id, stopWithinFence, commandResult, file, 5, { activation });
      stoppedId = id;
    },
    stopOutstanding: () => stopOutstanding(source),
    preserveNativeProcesses: async (owner, id) => {
      await command(["docker", "exec", "--user", "0", id, ...managedNativePreservationArgs(owner)], { timeoutMs: withinFence(5_000, "native process preservation") });
    },
    fenceStands,
    recordBoundary: async container => {
      const [{ SqliteAgentRegistryStore }, { normalizeRegistry }] = await Promise.all([
        import("../src/lib/agent/sqliteRegistryStore"), import("../src/lib/agent/registry"),
      ]);
      withinFence(Infinity, "managed retirement boundary");
      const registry = new SqliteAgentRegistryStore(path.join(stateDir, "agent-registry.sqlite"), {
        readOnly: true, normalize: normalizeRegistry, initialSnapshot: normalizeRegistry({ version: 2, entries: {}, receipts: {} }),
      });
      try {
        const evidence = registry.retirementEvidence(`structured-host:${JSON.stringify(owner)}`);
        writeJsonDurably(path.join(stateDir, "deployments", `retirement-${request.epoch}.json`), {
          version: 1, at: new Date().toISOString(), epoch: request.epoch, revision: source.revision,
          activationOwner: owner, container, ...evidence,
        });
      } finally { registry.close(); }
    },
  });
  if (!fenceStands() || processIdentityStatus(owner) !== "dead") {
    throw new Error("the fenced provisioning controller has no verified exit");
  }
  if (file && stoppedId) recordManagedExit(file, stoppedId);
}

/** An older Viewer can checkpoint SQLite while its inline controller is
 * awaiting an install. Its activation owner must exit under the same fence. */
async function requireProvisioningQuiescence(source: ViewerReleaseIdentity, fence: HotStateAuthority): Promise<void> {
  if (!priorManagedStop(source)) {
    if (fence.checkpoint?.provisioningStopped === true) return;
    // Provisioning starts only after activation records this process's identity.
    if (!fence.activationOwner && !fence.activationReadyAt) return;
    if (fence.activationOwner && processIdentityStatus(fence.activationOwner) === "dead") return;
  }
  const deadline = checkpointFenceDeadline();
  await retireProvisioningSource(source, fence, (ceilingMs, step) => {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) throw new Error(`hot-state fence deadline exhausted during ${step}`);
    return Math.min(ceilingMs, remaining);
  });
}

async function checkpointHotStateFence(
  request: HotStateAuthority,
  revision: string,
  deadline: number,
  legacy: Awaited<ReturnType<typeof legacyRollbackMirrorBudget>>,
  candidate?: ViewerReleaseIdentity,
  retired?: () => void,
): Promise<HotStateAuthority> {
  const readFence = () => {
    const current = readHotStateAuthority(stateDir);
    if (current?.mode !== "fencing" || current.epoch !== request.epoch
      || current.releaseRevision !== revision) throw new Error("hot-state fence changed while awaiting Viewer quiescence or checkpoint");
    return current;
  };
  const withinFence = (ceilingMs: number, step: string) => {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) throw new Error(`hot-state fence deadline exhausted during ${step}`);
    return Math.min(ceilingMs, remaining);
  };
  if (candidate && priorManagedStop(candidate)) {
    await retireProvisioningSource(candidate, request, withinFence);
    retired?.();
  } else if (request.activationOwner) {
    const started = performance.now();
    for (;;) {
      const current = readFence();
      if (current.checkpoint) return current;
      // Only positive death permits the adapter to checkpoint for the Viewer.
      // A live or unreadable identity keeps its startup/release barrier.
      if (processIdentityStatus(request.activationOwner) === "dead") break;
      if (candidate && performance.now() - started >= 10_000) {
        reportAdapterPhase(adapterAction, "retiring the unresponsive managed Viewer");
        await retireProvisioningSource(candidate, request, withinFence);
        retired?.();
        break;
      }
      const quiescenceMs = 30_000 + legacy.timeoutMs;
      if (performance.now() - started >= quiescenceMs) throw new Error(`Viewer did not acknowledge hot-state quiescence within ${quiescenceMs} ms`);
      await Bun.sleep(withinFence(25, "Viewer quiescence"));
    }
  }
  const previousExplicitRevision = process.env[HOT_STATE_RELEASE_REVISION_ENV];
  process.env[HOT_STATE_RELEASE_REVISION_ENV] = revision;
  try {
    const [{ checkpointHotStateRollbackMirrorsInWorker }, mirrorSizes] = await Promise.all([
      import("../src/lib/state/durability"), priorRollbackMirrorSizes(),
    ]);
    /* The adapter reaches this only for a Viewer it has established is dead,
       carrying that release's own revision. It owns the fence for this step,
       so the barrier (#1905) admits the mirror writes — and only these. */
    const ready = readFence();
    if (ready.checkpoint) return ready;
    const sizes = Object.values(mirrorSizes);
    const totalBytes = sizes.reduce((total, bytes) => total + bytes, 0);
    const sizedBytes = sizes.length === Object.keys(CORE_ROLLBACK_MIRRORS).length
      ? totalBytes : Math.max(totalBytes, MISSING_MIRROR_BYTES);
    const timeoutMs = 10_000 + 1_000 * Math.ceil(sizedBytes / MIRROR_BUDGET_UNIT);
    const revisions = await checkpointHotStateRollbackMirrorsInWorker(stateDir, request, {
      timeoutMs, mirrorSizes, workerDeadline: deadline - CHECKPOINT_REAP_RESERVE_MS, legacy,
    })
      .catch((error: unknown) => {
        throw new Error(`hot-state fence checkpoint for release ${revision.slice(0, 12)} failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      });
    for (;;) {
      withinFence(Infinity, "checkpoint acknowledgement");
      const current = readFence();
      if (current.checkpoint) return current;
      try {
        return acknowledgeHotStateFence(stateDir, request, revisions, { wait: false });
      } catch (error) {
        const acknowledged = readFence();
        if (acknowledged.checkpoint) return acknowledged;
        if (!(error instanceof FileTransactionBusyError)) throw error;
        await Bun.sleep(withinFence(25, "checkpoint acknowledgement"));
      }
    }
  } finally {
    if (previousExplicitRevision === undefined) delete process.env[HOT_STATE_RELEASE_REVISION_ENV];
    else process.env[HOT_STATE_RELEASE_REVISION_ENV] = previousExplicitRevision;
  }
}

async function fenceCurrentSqliteRelease(
  revision: string,
  destination: ViewerReleaseIdentity,
  retiringCandidate?: ViewerReleaseIdentity,
): Promise<HotStateAuthority | null> {
  const previous = readHotStateAuthority(stateDir);
  if (authorityMatchesRelease(previous, destination)) return previous;
  if (previous?.mode !== "sqlite" && previous?.mode !== "fencing") return null;
  if (previous.releaseRevision !== revision) {
    throw new Error("active hot-state authority differs from the rollback source release");
  }
  if (previous.mode === "fencing" && previous.checkpoint) return previous;
  const legacy = await legacyRollbackMirrorBudget(stateDir);
  const deadline = checkpointFenceDeadline();
  const request = publishHotStateAuthority(stateDir, "fencing", revision,
    {
      expectedCurrent: previous,
      ...(previous.activationReadyAt ? { activationReadyAt: previous.activationReadyAt } : {}),
      ...(previous.releaseReadyAt ? { releaseReadyAt: previous.releaseReadyAt } : {}),
      ...(retiringCandidate ? { retirementOwner: captureProcessIdentity(process.pid) } : {}),
    });
  let retired = false;
  try {
    return await checkpointHotStateFence(request, revision, deadline, legacy, retiringCandidate, () => { retired = true; });
  } catch (error) {
    // An acknowledged exit and an unresolved stop both bar the old writer.
    // Rollback reconciles the recorded ID under the original fence.
    if (!retired && !(retiringCandidate && stopOutstanding(retiringCandidate))) {
      restoreHotStateAuthority(stateDir, previous, request);
    }
    throw error;
  }
}

function budgetMs(name: string, fallback: number, floor: number): number {
  const requested = Number(process.env[name] || fallback);
  return Number.isFinite(requested) ? Math.max(floor, requested) : fallback;
}

/** The host publishes the deadline it will enforce for this action, and it
    kills the process group on expiry. Every hand-over budget is fitted inside
    that number, so a configured budget cannot restore the inversion of #1216
    where the host killed the adapter before the adapter could report. */
function hostActionDeadlineMs(): number {
  const fallback = adapterAction === "rollback" ? ROLLBACK_ACTION_TIMEOUT_MS : PROMOTE_ACTION_TIMEOUT_MS;
  const published = Number(process.env.LLV_DEPLOYMENT_ADAPTER_ACTION_DEADLINE_MS || fallback);
  return Number.isFinite(published) && published > 0 ? published : fallback;
}

/* #1216. An SQLite promote hands hot state from a live incumbent to the
   candidate in two ordered steps, each with its own budget and its own visible
   outcome. Step one waits for the incumbent to let go; the durable target flip
   already fenced it out of SQLite writes, so a lingering incumbent is reported
   rather than fatal. Step two waits for the candidate to publish activation and
   names what it saw when it gives up. Both budgets sit inside the host-side
   promote deadline, so the adapter always outlives its own waits and the
   operator reads a reason instead of a bare timeout. */
async function handOverHotState(
  candidate: ViewerReleaseIdentity,
  current: ViewerReleaseIdentity | null,
  phase: (value: string) => void,
): Promise<string | null> {
  if (!hotStateActivationApplies(candidate.hotStateBackend)) return null;
  const budgets = fitHandOverBudgets({
    releaseMs: budgetMs("LLV_INCUMBENT_HOT_STATE_RELEASE_TIMEOUT_MS", INCUMBENT_RELEASE_TIMEOUT_MS, 0),
    activationMs: budgetMs("LLV_HOT_STATE_ACTIVATION_TIMEOUT_MS", HOT_STATE_ACTIVATION_TIMEOUT_MS, 100),
  }, hostActionDeadlineMs());
  const releasePollMs = budgetMs("LLV_INCUMBENT_HOT_STATE_RELEASE_POLL_MS", INCUMBENT_RELEASE_POLL_MS, 5);
  const activationPollMs = budgetMs("LLV_HOT_STATE_ACTIVATION_POLL_MS", HOT_STATE_ACTIVATION_POLL_MS, 5);
  const authority = () => readHotStateAuthority(stateDir);
  const activated = () => hotStateActivationSatisfied(authority(), candidate.revision);
  const incumbent = current && current.container !== candidate.container ? current.container : null;
  let release = INCUMBENT_RELEASE_NOT_REQUIRED;
  if (incumbent !== null) {
    phase(incumbentHotStateReleasePhase("unknown", 0, budgets.releaseMs));
    release = await awaitIncumbentHotStateRelease({
      inspect: () => containerState(incumbent),
      activated,
      sleep: (delayMs) => Bun.sleep(delayMs),
      reportPhase: phase,
      timeoutMs: budgets.releaseMs,
      pollMs: releasePollMs,
    });
  }
  phase(hotStateActivationPhase(hotStateActivationObservation(authority(), candidate.revision), 0, budgets.activationMs));
  const activation = await awaitHotStateActivation({
    revision: candidate.revision,
    readAuthority: authority,
    release,
    inspectCandidate: () => containerState(candidate.container),
    sleep: (delayMs) => Bun.sleep(delayMs),
    reportPhase: phase,
    timeoutMs: budgets.activationMs,
    pollMs: activationPollMs,
  });
  return hotStateHandOverSummary(release, activation.waitedMs);
}

async function promoteTarget(
  candidate: ViewerReleaseIdentity,
  phase: (value: string) => void = () => {},
  witness?: MarkerWitness,
): Promise<ViewerMcpRuntimePublicationEvidence> {
  // This runs before the journal can fence or switch, including recovery from
  // a journal already at "promoting".
  await bindCandidateContainer(candidate);
  const current = readCurrentRelease();
  const published = !!current && releasesEqual(current, candidate);
  if (!published && current && await restoreRefusedRetirement(current)) throw new Error("the managed Viewer stop was already refused");
  if (!published && current?.artifactEvidence) {
    await checkRollbackBinding(current, await inspectRollbackIncumbent(current));
    if (!targetMatches(readCurrentRelease(), current)) throw new Error("the serving release changed during rollback preflight");
  }
  const initialAuthority = readHotStateAuthority(stateDir);
  let handoff = candidate.artifactEvidence === true ? readHandoff(candidate) : null;
  if (candidate.artifactEvidence === true && current?.hotStateBackend === HOT_STATE_BACKEND
    && current.revision === candidate.revision && !published) {
    throw new Error("a different container at the same revision has no distinct SQLite promotion fence");
  }
  if (candidate.artifactEvidence === true && !handoff) {
    if (published) throw new Error("live-work handoff census is missing after publication");
    const empty = { hosts: {}, pendingMarkers: {} };
    const claimOwner = initialAuthority?.activationOwner && initialAuthority.releaseRevision === current?.revision
      ? `structured-host:${JSON.stringify(initialAuthority.activationOwner)}` : undefined;
    const rows = current ? handoffRows(current, { purpose: "census", claimOwner }) : new Map();
    const census = candidateHandoffAtFence(empty, rows, processIdentityStatus, {}, claimOwner);
    const preFenceDeaths = current?.hotStateBackend === HOT_STATE_BACKEND && initialAuthority?.releaseRevision === current.revision
      ? observeHistoricalDeaths(rows, initialAuthority, processIdentityStatus, current, candidate) : undefined;
    handoff = { revision: candidate.revision, predecessor: current, census, fenced: false,
      ...(preFenceDeaths && sameAuthority(initialAuthority, readHotStateAuthority(stateDir)) ? { preFenceDeaths } : {}) };
    writeDurableJson(handoffFile(candidate.container), handoff);
  }
  if (handoff?.predecessor !== undefined && !(handoff.fenced && published)
    && !targetMatches(handoff.predecessor, current)) throw new Error("the predecessor changed after the host census");
  const savedEpoch = handoff?.fenceEpoch;
  if (savedEpoch !== undefined) {
    const matches = published
      ? initialAuthority?.epoch === savedEpoch + 1 && authorityMatchesRelease(initialAuthority, candidate)
      : initialAuthority?.epoch === savedEpoch && initialAuthority.mode === "fencing" && initialAuthority.checkpoint
        && initialAuthority.releaseRevision === current?.revision;
    if (!matches) throw new Error("the saved host census belongs to another promotion fence");
  }
  phase("fencing the current SQLite release");
  let fence: HotStateAuthority | null = null;
  if (current?.hotStateBackend === HOT_STATE_BACKEND && current.revision !== candidate.revision) {
    // The old Viewer may still be running its revision's fixed ten-second
    // checkpoint. Pass the retiring release so the host can stop that managed
    // writer after the fence wait and own the complete size-based checkpoint.
    fence = savedEpoch === undefined ? await fenceCurrentSqliteRelease(current.revision, candidate, current) : initialAuthority;
    if (fence?.mode !== "fencing" || fence.releaseRevision !== current.revision || !fence.checkpoint) {
      throw new Error("the predecessor has no acknowledged host census fence");
    }
    await requireProvisioningQuiescence(current, fence);
  }
  if (handoff && (!handoff.fenced || (handoff.predecessor === undefined && !published))) {
    if (published) throw new Error("the host census was not fenced before publication");
    const retired = fence?.mode === "fencing" ? retiredHandoffHosts(stateDir, fence) : {};
    const claimOwner = fence?.mode === "fencing" && fence.activationOwner ? `structured-host:${JSON.stringify(fence.activationOwner)}` : undefined;
    const includeCold = [...new Set([...Object.keys(handoff.census.hosts), ...Object.keys(handoff.census.pendingMarkers),
      ...Object.keys(handoff.census.settledMarkers ?? {}),
      ...Object.keys(handoff.census.markerKeys ?? {}), ...Object.keys(retired)])];
    const census = current ? candidateHandoffAtFence(
      handoff.census, handoffRows(current, { purpose: "census", includeCold, claimOwner }),
      identity => handoffProcessStatus(identity, processIdentityStatus), retired, claimOwner,
    ) : handoff.census;
    const markerSources = current && fence && handoff.preFenceDeaths
      && JSON.stringify(current) === JSON.stringify(handoff.predecessor)
      && ["read", "sqlite"].includes(String(rehearsalRegistryMode(current)))
      ? (await import("../src/runtime-host/historicalMarkerScope")).readMarkerFenceObservations(
        stateDir, candidate, current, fence, census, handoff.preFenceDeaths, processIdentityStatus, witness,
      ) : undefined;
    handoff = { ...handoff, preFenceDeaths: undefined, markerSources, predecessor: current, census, fenced: true,
      ...(fence?.mode === "fencing" ? { fenceEpoch: fence.epoch } : {}) };
    writeDurableJson(handoffFile(candidate.container), handoff);
  }
  const { publication } = switchTarget(candidate, "activate", undefined, fence, phase,
    { previousTarget: current, previousAuthority: fence ?? initialAuthority });
  const hotStateHandOver = await handOverHotState(candidate, current, phase);
  /* The hand-over outcome travels with the publication evidence so the
     deployment journal keeps it even when the promote finishes between two
     samples of the adapter phase file (#1216). */
  return hotStateHandOver === null ? publication : { ...publication, hotStateHandOver };
}

async function currentMcpRuntime(): Promise<ViewerMcpRuntimeIdentity> {
  const current = readCurrentRelease();
  if (current?.mcpRuntime) return current.mcpRuntime;
  const revision = await command(["git", "-C", mcpRuntimeRoot, "rev-parse", "HEAD"]);
  return mcpRuntimeStore.legacyRuntimeIdentity(revision);
}

/* #618 successor-boot reconcile. A deployment driven by an older adapter
   promotes the new Viewer without ever publishing a matching MCP runtime, so
   the successor generation is the first process that can repair it: it stages
   from its own package, installs the launcher, and gates on the full tool
   surface. `stagePreparedPackage` derives its release id from the deployment
   id, so a boot that crashed mid-reconcile reuses (never duplicates) the same
   release, and a boot that already matches does nothing at all. */
async function reconcileMcpRuntime(
  revision: string,
  healthProbe?: {
    healthProbeCapability: string;
    healthProbeAdmissions: McpHealthProbeAdmissionConsumer;
  },
): Promise<ViewerMcpRuntimeReconciliation | null> {
  if (!/^[0-9a-f]{40}$/.test(revision)) throw new Error("runtime-host MCP revision is invalid");
  const previous = readTarget();
  if (previous.revision !== revision) throw new Error("runtime-host MCP revision differs from the active Viewer release");
  const published = previous.mcpRuntime;
  if (published?.source === "managed" && published.revision === revision) return null;
  const runtime = mcpRuntimeStore.stagePreparedPackage(deploymentPackageRoot, `runtime-host-bootstrap-${revision}`, revision);
  try {
    mcpRuntimeStore.installStableLauncher(deploymentPackageRoot);
    const { publication } = switchTarget({ ...previous, mcpRuntime: runtime }, "activate");
    const probeEnvironment = mcpProbeEnvironment(stableEndpoint, targetFile, process.env, optionalServiceToken(previous));
    const health = await probeMcpRuntime({
      command: process.execPath,
      args: [path.join(mcpRuntimeRoot, "bin", "mcp-server.mjs")],
      cwd: mcpRuntimeRoot,
      env: probeEnvironment,
      runtime,
      ...(healthProbe ?? {}),
    });
    if (!health.ok) throw new Error(health.detail ?? "runtime-host MCP reconciliation health gate failed");
    return { publication, health };
  } catch (error) {
    let restoreError: unknown = null;
    try { writeReleaseTarget(targetFile, previous); } catch (failure) { restoreError = failure; }
    try { mcpRuntimeStore.retire(runtime); } catch (failure) { restoreError ??= failure; }
    if (restoreError) {
      const message = error instanceof Error ? error.message : "runtime-host MCP reconciliation failed";
      const restoreMessage = restoreError instanceof Error ? restoreError.message : "MCP target restore failed";
      throw new Error(`${message}; restore failed: ${restoreMessage}`);
    }
    throw error;
  }
}

/** #518 runtime-host generation handoff (see hostSuccessor.ts for the
    ordering contract). Every mutation is a short-lived CLI call against the
    host Docker daemon, so the successor container exists daemon-side before
    the predecessor generation is allowed to exit; this adapter process never
    needs to survive that exit. Only the runtime-host generation changes —
    Viewer containers and the engine processes they own are never signalled. */
async function stageRuntimeHostSuccessor(
  candidate: ViewerReleaseIdentity,
  phase: (value: string) => void = () => {},
): Promise<void> {
  const registryBackendMode = viewerRegistryBackendMode(
    viewerComposeServiceFromConfig(fs.readFileSync(composeConfigFile(candidate.container), "utf8")),
  );
  await stageRuntimeHostSuccessorContainer(candidate, runtimeHostImageTag, {
    docker: (argv) => command(["docker", ...argv]),
    /* #1216: the staging action has an eleven-second stability wait and half a
       dozen Docker calls inside a sixty-second host budget. Without a phase it
       reported "waiting for the adapter process" and named nothing. */
    reportPhase: phase,
    writeRelease: (record) => writeRuntimeHostRelease(record, runtimeHostReleaseFile()),
    readRelease: () => readRuntimeHostRelease(runtimeHostReleaseFile()),
    readHandoffIntent: () => readRuntimeHostHandoffIntent(runtimeHostHandoffIntentFile()),
    writeHandoffIntent: (intent) => writeRuntimeHostHandoffIntent(intent, runtimeHostHandoffIntentFile()),
    clearHandoffIntent: () => clearRuntimeHostHandoffIntent(runtimeHostHandoffIntentFile()),
    fenceOwnerPid: () => {
      try {
        const owner = JSON.parse(fs.readFileSync(`${runtimeSocket}.lock`, "utf8")) as { pid?: unknown };
        return Number.isInteger(owner.pid) && (owner.pid as number) > 0 ? owner.pid as number : null;
      } catch {
        return null;
      }
    },
  }, { registryBackendMode });
}

export interface BootstrapReleaseDependencies {
  runtimeSocket: string;
  targetExists(): boolean;
  resolveRevision(requested: string): Promise<string>;
  buildCandidate(deploymentId: string, revision: string): Promise<ViewerReleaseIdentity>;
  startCandidate(candidate: ViewerReleaseIdentity): Promise<void>;
  verifyCandidate(
    candidate: ViewerReleaseIdentity,
    healthProbeCapability: string,
    healthProbeAdmissions: McpHealthProbeAdmissionConsumer,
  ): Promise<ViewerHealthEvidence>;
  publishTarget(candidate: ViewerReleaseIdentity): Promise<void>;
  targetMatches(candidate: ViewerReleaseIdentity): boolean;
  retireCandidate(candidate: ViewerReleaseIdentity): Promise<void>;
}

export async function runBootstrapRelease(
  input: Record<string, unknown>,
  dependencies: BootstrapReleaseDependencies = {
    runtimeSocket,
    targetExists: () => fs.existsSync(targetFile),
    resolveRevision,
    buildCandidate,
    startCandidate,
    verifyCandidate: (candidate, healthProbeCapability, healthProbeAdmissions) =>
      verify(candidate, candidate.endpoint, { healthProbeCapability, healthProbeAdmissions, bootstrap: true }),
    publishTarget: async (candidate) => {
      await promoteTarget(candidate);
    },
    targetMatches: (candidate) => releasesEqual(readTarget(), candidate),
    retireCandidate: retireRelease,
  },
) {
  return bootstrapViewerRelease(String(input.revision ?? "origin/main"), `bootstrap-${randomUUID()}`, {
    ...dependencies,
    verifyCandidate: (candidate) => withBootstrapMcpHealthProbeAdmission(
      dependencies.runtimeSocket,
      (healthProbeCapability, healthProbeAdmissions) =>
        dependencies.verifyCandidate(candidate, healthProbeCapability, healthProbeAdmissions),
    ),
  });
}

async function delegatedHealthProbeAdmission(
  hostCapability: string | undefined,
): Promise<{
  healthProbeCapability: string;
  healthProbeAdmissions: McpHealthProbeAdmissionConsumer;
} | undefined> {
  if (!await admittedMcpHealthProbe(hostCapability)) return undefined;
  const admissions = new McpHealthProbeAdmissions();
  return {
    healthProbeCapability: admissions.issue(),
    healthProbeAdmissions: admissions,
  };
}

async function main(): Promise<unknown> {
  if (process.env.LLV_DEPLOYMENT_ADAPTER_PROTOCOL !== "1") throw new Error("deployment adapter protocol is required");
  const action = process.argv[2];
  adapterAction = String(action ?? "unknown");
  adapterActionStarted = performance.now();
  const input = JSON.parse(await Bun.stdin.text()) as Record<string, unknown>;
  if (action !== "resolve-revision") {
    reportAdapterPhase(String(action ?? "unknown"), "recovering an interrupted Viewer release switch");
    recoverInterruptedReleaseSwitch();
  }
  if (action === "bootstrap-release") return runBootstrapRelease(input);
  const healthProbeCapability = typeof input.healthProbeCapability === "string"
    ? input.healthProbeCapability
    : undefined;
  if (action === "resolve-revision") {
    try { return { revision: await resolveRevision(String(input.trackedRevision ?? input.revision ?? ""), input.trackedRevision !== undefined) }; }
    catch (error) {
      if (error instanceof DeploymentRevisionRefused) return { revisionRefused: error.message };
      throw error;
    }
  }
  if (action === "build-candidate") {
    try { return await buildCandidate(String(input.deploymentId ?? ""), String(input.revision ?? "")); }
    catch (error) {
      if (!(error instanceof CandidateBuildRefusal)) throw error;
      return { buildRefused: error.message, retry: error.retry };
    }
  }
  if (action === "start-candidate") { await startCandidate(release(input.candidate)); return {}; }
  if (action === "current-release") {
    const current = readCurrentRelease();
    if (current === null) return null;
    const state = await containerState(current.container);
    if (state !== "running" && !(state === "exited" && await lateStoppedPredecessor(current))) {
      throw new Error(`current release container is ${state}`);
    }
    return current;
  }
  if (action === "current-mcp-runtime") return currentMcpRuntime();
  if (action === "reconcile-mcp-runtime") {
    const healthProbe = await delegatedHealthProbeAdmission(healthProbeCapability);
    return reconcileMcpRuntime(
      String(input.revision ?? ""),
      healthProbe,
    );
  }
  if (action === "verify-candidate") {
    const candidate = release(input.candidate);
    const healthProbe = await delegatedHealthProbeAdmission(healthProbeCapability);
    return verify(candidate, candidate.endpoint, {
      reportPhase: (phase) => reportAdapterPhase(action, phase),
      ...(healthProbe ?? {}),
    });
  }
  const witness = adapterMarkerWitness(input.markerWitness);
  if (action === "promote") {
    const candidate = release(input.candidate);
    deploymentCandidate = candidate.container;
    if (candidate.mcpRuntime?.source !== "managed") throw new Error("candidate MCP runtime identity is missing");
    return promoteTarget(candidate, (phase) => reportAdapterPhase(action, phase), witness);
  }
  if (action === "verify-promoted") {
    reportAdapterPhase(action, promotedViewerReadinessPhase(null));
    const candidate = release(input.candidate);
    const healthProbe = await delegatedHealthProbeAdmission(healthProbeCapability);
    const reportPhase = (phase: string) => reportAdapterPhase(action, phase);
    const ready = async () => {
      while (true) {
        const admissions = healthProbe ? new McpHealthProbeAdmissions() : null;
        const health = await verify(candidate, stableEndpoint, {
          expectedAssetsEndpoint: candidate.endpoint, reportPhase,
          ...(admissions ? { healthProbeCapability: admissions.issue(), healthProbeAdmissions: admissions } : {}),
        });
        if (health.ok || !health.processReady) return health;
        reportPhase("waiting for promoted MCP readiness");
        await Bun.sleep(1_000);
      }
    };
    if (candidate.artifactEvidence !== true) return ready();
    const { settledMarkerKeys } = await import("../src/runtime-host/historicalMarkerScope");
    let record: LiveHandoffRecord | null = null;
    let censusDigest = "";
    let markerAcceptance: { censusDigest: string; activation: string } | undefined;
    const health = await awaitPromotedHandoff(ready, poll => {
      markerAcceptance = undefined;
      record ??= readHandoff(candidate, bytes => { censusDigest = createHash("sha256").update(bytes).digest("hex"); });
      if (!record?.fenced) throw new Error("the predecessor's fenced host census is missing");
      if (record.predecessor === undefined && candidate.hotStateBackend === HOT_STATE_BACKEND) {
        throw new Error("the legacy host census cannot identify the published SQLite fence");
      }
      const authority = readHotStateAuthority(stateDir);
      if (!releasesEqual(readTarget(), candidate) || (record.fenceEpoch !== undefined
        && (authority?.releaseRevision !== candidate.revision || authority.epoch !== record.fenceEpoch + 1))) {
        throw new Error("the active release differs from the fenced handoff");
      }
      const owner = authority?.mode === "sqlite" && authority.releaseRevision === candidate.revision ? authority.activationOwner : null;
      if (record.fenceEpoch !== undefined && candidate.hotStateBackend === HOT_STATE_BACKEND
        && (!owner || processIdentityStatus(owner) !== "alive")) throw new Error("the promoted activation owner is unavailable");
      const markerKeys = [...new Set([...Object.keys(record.census.pendingMarkers), ...Object.keys(record.census.settledMarkers ?? {}), ...Object.keys(record.census.markerKeys ?? {})])];
      const pollKeys = poll ? [...Object.keys(record.census.hosts), ...markerKeys] : undefined;
      const rows = handoffRows(candidate, { purpose: "adoption", pollKeys, markerKeys });
      const handoffStatus = (identity: Parameters<typeof processIdentityStatus>[0]) => handoffProcessStatus(identity, processIdentityStatus);
      const owns = (claimOwner: string, process: Parameters<typeof processIdentityStatus>[0]) => {
        const claimant = structuredClaimIdentity(claimOwner);
        return !!owner && !!claimant && sameRecordedProcessIdentity(owner, claimant)
          && handoffStatus(owner) === "alive" && handoffStatus(process) === "alive";
      };
      const hosts = candidateHandoffAdopted(record.census.hosts, rows, owns);
      const settled = new Set(hosts.completed === hosts.total ? settledMarkerKeys(stateDir, candidate, record.predecessor, record.fenceEpoch, record.census, record.markerSources, rows, handoffStatus, witness) : []);
      const markerCensus = { ...record.census.pendingMarkers, ...(record.census.settledMarkers ?? {}), ...(record.census.markerKeys ?? {}) };
      const markerKeyCensus = record.census.markerKeys ?? {};
      const hostMarkerBlockers = candidateHandoffBlockingHosts(record.census.hosts, rows, owns)
        .filter(key => Object.hasOwn(markerKeyCensus, key));
      const markerResult = candidateHandoffMarkers(markerCensus, rows, owns, handoffStatus, settled, record.markerSources?.markers);
      const markers = { ...markerResult, blockingKeys: [...new Set([...markerResult.blockingKeys, ...hostMarkerBlockers])] };
      const after = readHotStateAuthority(stateDir);
      const unchanged = sameAuthority(after, authority);
      const sameActivationEpoch = candidate.hotStateBackend === HOT_STATE_BACKEND && authority?.mode === "sqlite"
        && after?.mode === "sqlite" && after.epoch === authority.epoch && after.releaseRevision === candidate.revision;
      if (!releasesEqual(readTarget(), candidate) || (!unchanged && !sameActivationEpoch)) {
        throw new Error("the active release changed while verifying handoff");
      }
      const activation = unchanged ? readyActivation(after, candidate.revision, processIdentityStatus) : null;
      if (settled.size && activation) markerAcceptance = { censusDigest, activation };
      return { hosts, markers, activation };
    }, reportPhase, () => Bun.sleep(5_000), candidate.hotStateBackend === HOT_STATE_BACKEND
      ? () => readyActivation(readHotStateAuthority(stateDir), candidate.revision, processIdentityStatus) : undefined);
    return health.ok && markerAcceptance ? { ...health, markerAcceptance } : health;
  }
  if (action === "candidate-log") return candidateContainerLog(release(input.candidate).container, 200);
  if (action === "rollback") {
    const previous = release(input.previous);
    const previousMcpRuntime = mcpRuntime(input.previousMcpRuntime);
    const candidate = release(input.candidate);
    deploymentCandidate = candidate.container;
    const currentTarget = readCurrentRelease();
    if (!currentTarget || (!targetMatches(currentTarget, candidate) && !targetMatches(currentTarget, previous))) {
      throw new Error("rollback target belongs to a different release");
    }
    const alreadyServing = targetMatches(currentTarget, previous);
    if (await restoreRefusedRetirement(currentTarget) && !alreadyServing) {
      throw new Error("the managed Viewer rollback stop was already refused");
    }
    const verifyRollback = async (assertBoundary: () => void) => {
      reportAdapterPhase(action, "verifying the rollback Viewer release");
      const remaining = Math.max(1, hostActionDeadlineMs() - (performance.now() - adapterActionStarted) - PROBE_TIMEOUT_MS);
      const evidence = await verifyViewer(previous, previous.endpoint, previous.endpoint, undefined,
        Math.min(remaining, budgetMs("LLV_ROLLBACK_READINESS_TIMEOUT_MS", ROLLBACK_READINESS_TIMEOUT_MS, 100)), assertBoundary, true);
      assertBoundary();
      if (!evidence.ok) throw new Error(evidence.detail ?? "rollback release health gate failed");
    };
    if (!alreadyServing) {
      // The standby uses the same traffic gate as a forward candidate. A
      // different port keeps its controllers inactive throughout readiness.
      if (new URL(currentTarget.endpoint).port === new URL(previous.endpoint).port) {
        throw new Error("rollback standby shares the serving Viewer port");
      }
      const servingAuthority = readHotStateAuthority(stateDir);
      const assertServing = () => {
        if (JSON.stringify(readCurrentRelease()) !== JSON.stringify(currentTarget)) {
          throw new Error("rollback target changed during standby readiness");
        }
        const current = readHotStateAuthority(stateDir);
        if (current?.epoch !== servingAuthority?.epoch || current?.releaseRevision !== servingAuthority?.releaseRevision
          || current?.mode !== servingAuthority?.mode) {
          throw new Error("rollback authority changed during standby readiness");
        }
      };
      reportAdapterPhase(action, "starting the rollback Viewer release");
      await startRollbackIncumbent(previous, assertServing);
      assertServing();
      await verifyRollback(assertServing);
      assertServing();
    }
    reportAdapterPhase(action, "fencing the promoted SQLite release");
    const currentAuthority = readHotStateAuthority(stateDir);
    const restoredFence = currentAuthority?.mode === "fencing"
      && currentAuthority.releaseRevision === previous.revision && currentAuthority.checkpoint
      && targetMatches(currentTarget, previous)
      ? currentAuthority : null;
    const retainedIncumbentFence = currentAuthority?.mode === "fencing"
      && currentAuthority.releaseRevision === previous.revision && !currentAuthority.checkpoint
      && targetMatches(currentTarget, previous)
      ? currentAuthority : null;
    const fence = restoredFence ?? (retainedIncumbentFence
      ? await checkpointHotStateFence(retainedIncumbentFence, previous.revision, checkpointFenceDeadline(),
        await legacyRollbackMirrorBudget(stateDir), previous)
      : await fenceCurrentSqliteRelease(candidate.revision, previous, candidate));
    if (fence?.mode === "fencing" && (!alreadyServing || stopOutstanding(currentTarget))) {
      await requireProvisioningQuiescence(currentTarget, fence);
    }
    // A native writer can outlive both its Viewer and the pre-v1 deferral.
    // Check the kernel fences while the outgoing controller cannot dispatch.
    if (!alreadyServing || !authorityMatchesRelease(currentAuthority, previous)) {
      await assertProvisioningWritersExited(stateDir);
    }
    const { publication, authority } = switchTarget(
      previous,
      "restore",
      previousMcpRuntime,
      fence,
      (phase) => reportAdapterPhase(action, phase),
      { previousTarget: currentTarget, previousAuthority: fence ?? currentAuthority },
    );
    const assertRestored = () => {
      const current = readHotStateAuthority(stateDir);
      if (!authorityMatchesRelease(current, previous) || current?.epoch !== authority?.epoch) {
        throw new Error("rollback authority changed after restore");
      }
      if (JSON.stringify(readCurrentRelease()) !== JSON.stringify(previous)) throw new Error("rollback target changed after restore");
    };
    if (alreadyServing) {
      // Recovery can re-enter with the destination already on the durable
      // target. A failed boot under its own saved fence needs authority first.
      assertRestored();
      reportAdapterPhase(action, "starting the rollback Viewer release");
      await startRollbackIncumbent(previous, assertRestored);
      assertRestored();
      await verifyRollback(assertRestored);
    }
    return publication;
  }
  if (action === "stage-host-successor") {
    const candidate = release(input.candidate);
    await stageRuntimeHostSuccessor(candidate, (phase) => reportAdapterPhase(action, phase));
    return {};
  }
  if (action === "verify-host-successor") {
    const candidate = release(input.candidate);
    return probeRuntimeHostSuccessor(runtimeSocket, {
      image: candidate.image,
      revision: candidate.revision,
      container: runtimeHostSuccessorName(candidate.revision, candidate.image),
    });
  }
  if (action === "complete-host-handoff") {
    const generation = runtimeHostGeneration(input.generation);
    await completeRuntimeHostHandoff(generation, {
      docker: (argv) => command(["docker", ...argv]),
      readHandoffIntent: () => readRuntimeHostHandoffIntent(runtimeHostHandoffIntentFile()),
      readRollbackTarget: () => readRuntimeHostRollbackTarget(runtimeHostRollbackTargetFile()),
      writeRollbackTarget: (target) => writeRuntimeHostRollbackTarget(target, runtimeHostRollbackTargetFile()),
      clearHandoffIntent: () => clearRuntimeHostHandoffIntent(runtimeHostHandoffIntentFile()),
    });
    return {};
  }
  if (action === "retire") { await retireRelease(release(input.release)); return {}; }
  if (action === "retain-only") {
    if (!Array.isArray(input.releases)) throw new Error("retained releases are invalid");
    await retainOnly(input.releases.map(release));
    return {};
  }
  throw new Error("deployment adapter action is unsupported");
}

if (import.meta.main) {
  let output: string;
  let exitCode = 0;
  try {
    output = `${JSON.stringify(await main())}\n`;
  } catch (error) {
    output = adapterFailureOutput(error instanceof Error ? error.message : "deployment adapter failed");
    exitCode = 1;
  }
  const stream = exitCode === 0 ? process.stdout : process.stderr;
  await new Promise<void>((resolve, reject) => {
    stream.write(output, (error) => error ? reject(error) : resolve());
  });
  process.exit(exitCode);
}
