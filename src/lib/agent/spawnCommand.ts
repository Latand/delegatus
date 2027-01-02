import { mayReadStartMemory } from "./startContextAccess";
import { contextForStart } from "./startContext";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import { localLegatusProject } from "@/lib/orchestrator/legatusSeat";
import { notifyLegatus } from "@/lib/monitor/seatAgenda";
import { preflightCodexProtocol } from "@/lib/accounts/codexPinnedProtocol";
import { hardenedRedact } from "@/lib/view/compactText";
import { assertProactiveTaskExecution, proactiveConversationTaskIds } from "@/lib/tasks/proactiveExecution";
import type { SpawnReceipt } from "./registry";
import { projectStartSeatOperation } from "@/lib/projects/startContract";
import { isRegistryWriterBusyError } from "./registry";
import { FileTransactionBusyError } from "@/lib/state/fileTransaction";
import { recordActualSpawnAccountOffLoop } from "./spawnAccountSettlement";
import { withSpawnDiagnostics, bindSpawnDiagnostics, spawnDiagnosticError } from "./spawnDiagnostics";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sameRecordedProcessIdentity } from "@/lib/processIdentity";

export function admittedSpawnCwd(rawCwd: string): string {
  return path.resolve(rawCwd === "~" || rawCwd.startsWith("~/") ? path.join(os.homedir(), rawCwd.slice(1)) : rawCwd);
}
export function admittedSpawnProject(rawCwd: string): string | null {
  return projectForCwd(admittedSpawnCwd(rawCwd.trim()));
}

import { codexLaunchTier, CodexServiceTierUnavailableError, hiddenAccountsTierRefusal } from "@/lib/accounts/codexServiceTiers";
import { NextRequest, NextResponse } from "next/server";
import { deferSpawnWork } from "./spawnDeferral";

import { operatorLocale } from "@/lib/operator/settings";
import { accountsCollectionRevision } from "@/lib/accounts/accountsStore";
import { UnknownAccountError } from "@/lib/accounts/codex";
import { UnknownClaudeAccountError } from "@/lib/accounts/claude";
import { accountMutationHeld } from "@/lib/accounts/accountMutationContext";
import { accountProbeIdentity, accountProbeSnapshot, AccountAdmissionChangedError, AccountMutationBusyError, isAccountAdmissionRetryable, withAccountMutationLockAsync } from "@/lib/accounts/accountMutation";
import { accountManager, ProjectAccountRefusedError, resolveHealthySpawnAccount, type HealthySpawnAccountResolution } from "@/lib/accounts/manager";
import { emptyLaunchProfile, validExplicitProject } from "@/lib/accounts/migration/contracts";
import { requestClaudeAccountDecision } from "@/lib/accounts/claudeAccountDecisions";
import { recordOperatorRequest } from "@/lib/activity/requestLedger";
import { antigravityBinaryGap, copilotBinaryGap, freshSpecFor, resolveCodexBinary, type AgentEngine } from "@/lib/agent/cli";
import { NoAntigravityAccountError, UnknownAntigravityAccountError } from "@/lib/accounts/antigravity";
import { NoCopilotAccountError, UnknownCopilotAccountError } from "@/lib/accounts/copilot";
import { agentRegistry, prepareAgentRegistry, identityMaterializationFence, SpawnChildLimitError, type SpawnLauncher, type SpawnRequest } from "@/lib/agent/registry";
import { PERSISTENT_EFFORT, persistentModelRefusal, reasoningFromBody, rememberedEffort } from "@/lib/agent/efforts";
import { readCodexCliVersion } from "@/lib/accounts/codexCliPersistent";
import { PersistentModeUnavailableError } from "@/lib/accounts/codexPersistent";
import { guardedDiskCleanerProfile } from "./cleanerLaunchPolicy";
import { ownerRelayHandoffSpawnAuthorized } from "@/lib/externalRelay/ownerAuthority";
import { scheduledCleanerRunProvenance } from "@/lib/cleaner/store";
import { grantedMcpServers, mcpServersForSession, normalizeSpawnMcpServers, SCHEDULED_REPORT_SESSION_CLASS, type McpSessionClass } from "@/lib/agent/mcpAllowlist";
import { normalizeSpawnPlugins, pluginAllowlistForSession, SCHEDULED_REPORT_PLUGINS, sessionOriginFor } from "@/lib/agent/pluginAllowlist";
import { codexModelSupportsImages, defaultModelFor, modelFromBody, validateLaunchModel } from "@/lib/agent/models";
import { directOperatorActivityAuthority } from "@/lib/agent/operatorAuthority";
import { recordMessageAuthor, recordTeamEvent, refuseAnonymous, teamActor } from "@/lib/team";
import { resolveSpawnRole, roleSpawnPrompt } from "@/lib/roles/registry";
import { ENGINE_NOT_CONNECTED, engineNotConnectedDetails, engineNotConnectedMessage, engineReadinessAsync, type EngineReadiness } from "@/lib/accounts/engineConnection";
import { assertDarwinStructuredRuntime } from "@/lib/proc/darwinIdentity";
import { spawnAdmissionBodyDigest, spawnContentDigest, spawnParentSelector, spawnRequestDigests } from "@/lib/agent/spawnIdentity";
import { resolveSpawnLineageOffLoop, SpawnParentError } from "@/lib/agent/spawnParent";
import { LaunchMembershipError } from "@/lib/tasks/launchMembership";
import {
  SpawnAdmissionError,
  SpawnAdmissionFenceConflictError,
  SpawnAdmissionFenceError,
  isSpawnDeniedRole,
  readSpawnAdmissionFence,
  recordSpawnAdmissionRejection,
  spawnTaskProjectError,
  type SpawnAdmissionFenceResult,
} from "@/lib/agent/spawnAdmission";
import { spawnRejectionResponse, spawnReplayStatus, spawnResponseForReceipt, type SpawnResponse } from "@/lib/agent/spawnResponse";
import { headCwd } from "@/lib/agent/transcript";
import { persistHandoffLineage, rememberHandoffChild } from "@/lib/handoffLineage";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { runtimeHostClient, isRuntimeHostTransportFailure } from "@/lib/runtime/client";
import { DEPLOY_ADMISSION_BUDGET_MS } from "@/lib/runtime/admissionBudget";
import { publishFilesRevision } from "@/lib/runtime/filesRevision";
import { runtimeImageCapability, storeRuntimeImages, type RuntimeImageUpload } from "@/lib/runtime/runtimeImageStore";
import { assertStructuredTextEnvelope, StructuredEnvelopeTooLargeError, type StructuredImageRef } from "@/lib/runtime/structuredContent";
import { composeStructuredFirstMessage } from "@/lib/runtime/structuredFirstMessage";
import { withRuntimeAdmissionRetry, queuedPinnedSpawnTitle, reconcileStructuredSpawnReplay, resolvePinnedSpawnAdmission, spawnStructuredConversation, structuredClaudePermissionMode } from "@/lib/runtime/structuredSpawn";
import { structuredSpawnGap, spawnTransport, type SpawnTransport } from "@/lib/runtime/spawnTransport";
import { adoptPipelineAttemptFromSource, pipelineAttemptTargetForSource } from "@/lib/pipelines/engine";
import { loadPipelines } from "@/lib/pipelines/store";
import { listFiles } from "@/lib/scanner";
import { projectForCwd, projectInfoFromCwd } from "@/lib/scanner/describe";
import { AccountProjectBindingsUnreadableError, accountProjectBindings, accountsHiddenFromMember, allowedAccountIdsForProject, hiddenAccountsSelectionRefusal, MemberAccountRefusedError } from "@/lib/accounts/projectBindings";
import { selectProjectAccount } from "@/lib/accounts/projectSelection";
import { memberWorkspacePrincipal, workspacePrincipalAccess, type WorkspacePrincipal } from "@/lib/team/workspacePrincipal";
import { existingTeamStore } from "@/lib/team/store";
import { TeamError } from "@/lib/team/members";
import { projectDirectoryCandidates } from "@/lib/scanner/projectDirectories";
import { derivedSpawnTitle, durableSemanticTitle, firstMeaningfulPromptLine, SPAWN_TITLE_REQUIRED_ERROR } from "@/lib/title";
import { admitRuntimeImagePayload as collectImagePayloads } from "@/lib/runtime/runtimeImageAdmission";
import { en } from "@/lib/i18n/en";
import { uk } from "@/lib/i18n/uk";
import type { ApiError } from "@/lib/types";
import { telegramSetUp } from "@/lib/telegram/launchReadiness";
import { turnWorkspacePrincipal } from "@/lib/runtime/telegramAuthority";
import { TELEGRAM_SEAT_INACTIVE_BEFORE_LAUNCH } from "@/lib/runtime/telegramConnectorEnv";
import { isCurrentOperatorSeat } from "@/lib/orchestrator/managerAuthoritySources";
import { VIEWER_AUTONOMOUS_SPAWN_HEADER } from "./capabilityHeader";
import { activeDrain } from "@/lib/selfUpdate/drain";
import { updateHoldWait } from "@/lib/selfUpdate/launchHold";

import { sourceCwdStatus } from "@/app/api/spawn/sourceCwd";
import { requestWorkspaceScope } from "@/lib/team/workspaceRoute";
import { spawnSizingRefusal } from "@/lib/roles/sizing";
import { launchRuntimeLabel, variantForParams } from "@/lib/roles/paramConfig";
import { conversationRuntime } from "./conversationRuntime";
import { AGENT_SPAWN_LINEAGE_ERROR, agentSpawnLineageError, authenticatedAgentSpawnCaller, isAgentInitiatedSpawn, mandatoryReviewsError, spawnLineageSelectorForCaller, type AuthenticatedSpawnCaller } from "@/app/api/spawn/admission";
import { internalServiceClaim } from "@/lib/agent/callerClaims";
import { CONTROL_REQUEST_HEADER, SPAWN_ADMISSION_MS, requestTime } from "@/lib/mcp/controlRequest";
import { spawnAccountErrorResponse } from "@/app/api/spawn/accountError";
import { NoHealthyClaudeAccountError } from "@/lib/accounts/spawnHealth";
import { attributeNamedAccountChoice } from "@/lib/accounts/accountOverrides";
import { machinePassAuthority } from "@/lib/memory/curation/store";
import { canonicalProject } from "@/lib/projects/aliases";
import { attestDeployerGrant, attestUpdatePanelGrant, type DeployerGrantApproval } from "@/lib/orchestrator/deployerGrant";

const SUGGEST_SCAN_LIMIT = 80;
const SUGGEST_MAX = 10;
const PIN_FALLBACK_TITLE_EN = en["spawnCard.pinUnavailableFallback"];
const PIN_FALLBACK_TITLE_UK_MESSAGE = uk["spawnCard.pinUnavailableFallback"];
const PIN_FALLBACK_TITLE_UK = typeof PIN_FALLBACK_TITLE_UK_MESSAGE === "string"
  ? PIN_FALLBACK_TITLE_UK_MESSAGE
  : PIN_FALLBACK_TITLE_EN;

class CleanerDrainHold extends Error {}

/** Viewer-authored task titles follow the operator's interface language
    (docs/design/orchestrator-reports.md §3.5, §4.2). The request's
    Accept-Language, which is the browser's language and ignores the toggle,
    decides only while no client has reported the interface language. */
export function viewerTitleLocale(chosen: "en" | "uk" | null, acceptLanguage: string | null): "en" | "uk" {
  if (chosen) return chosen;
  const language = acceptLanguage?.trim().toLowerCase() ?? "";
  return language === "uk" || language.startsWith("uk-") ? "uk" : "en";
}

function prefersUkrainian(req: Pick<NextRequest, "headers">): boolean {
  return viewerTitleLocale(operatorLocale(), req.headers.get("accept-language")) === "uk";
}

/** The one body of a refused account choice. `reason` says whether the project
    has no account list or the named account is outside it; a refusal for lack
    of capacity carries none. */
function projectAccountRefusedResponse(error: ProjectAccountRefusedError | MemberAccountRefusedError, project: string | null, hidden = false): NextResponse<ApiError> {
  const reason = error instanceof MemberAccountRefusedError ? error.reason
    : error.resolution.kind === "not_allowed" ? "outside_account_list"
      : error.resolution.kind === "inactive" ? "account_inactive" : undefined;
  /* A member's automatic pick on a project with no account list chose among
     accounts they are not shown: a refusal of capacity or availability names
     none of them and no limit window, whichever seam raised it. */
  const concealed = hidden && error instanceof ProjectAccountRefusedError && error.resolution.kind !== "not_allowed" && error.resolution.kind !== "inactive";
  const message = concealed ? hiddenAccountsSelectionRefusal(error.engine, project ?? "") : error.message;
  const body: ApiError & { code: string; reason?: string } = { error: message, code: "project_account_refused", ...(reason ? { reason } : {}) };
  return NextResponse.json(body, { status: 409 });
}

/** The health pass found no Claude account that can launch. Its message names
    labels, counts and the sign-in repair, which a member who is not shown the
    project's accounts may not learn: they get the refusal every other
    automatic choice gives them, with the same status and code. The owner keeps
    the diagnostic. */
function hiddenNoHealthyAccountResponse(error: unknown, project: string | null, hidden: boolean): NextResponse<ApiError> | null {
  if (!hidden || !(error instanceof NoHealthyClaudeAccountError)) return null;
  return NextResponse.json({ error: hiddenAccountsSelectionRefusal("claude", project ?? ""), code: "project_account_refused" }, { status: 409 });
}

function isSqliteBusy(error: unknown): boolean {
  const code = error && typeof error === "object" && "code" in error ? error.code : null;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return code === "SQLITE_BUSY" || /\bSQLITE_BUSY\b|database is (?:locked|busy)/i.test(message);
}

function pinFallbackTitle(req: Pick<NextRequest, "headers">): string {
  return prefersUkrainian(req)
    ? PIN_FALLBACK_TITLE_UK
    : PIN_FALLBACK_TITLE_EN;
}

/** Guards every admission pass of one launch. A `guardOnly` pass runs outside
    the account lease: it may refuse, and must leave every store unwritten. */
export type AccountAdmissionCommit = (pass?: { guardOnly: boolean }) => void;

export interface SpawnCommandDependencies {
  projectStartAdmission?(): void;
  /** Trusted in-process service authority; never read from the request body.
      `null` launches unbound, and absent leaves the launch to inherit its
      actor's or its parent's reach. */
  workspacePrincipal?: WorkspacePrincipal | null;
  registry: typeof agentRegistry;
  resolveHealthySpawnAccount: typeof resolveHealthySpawnAccount;
  resolveSpawnAccount: typeof accountManager.resolveSpawn;
  resolvePinnedSpawnAdmission?: typeof resolvePinnedSpawnAdmission;
  preflightProtocol?(account: HealthySpawnAccountResolution): Promise<void>;
  runtimeHostClient: typeof runtimeHostClient;
  publishFilesRevision?: typeof publishFilesRevision;
  spawnStructuredConversation: typeof spawnStructuredConversation;
  /** Clock and sleep seam for bounded handover retries. */
  runtimeAdmissionRetry?: Parameters<typeof withRuntimeAdmissionRetry>[1];
  assertStructuredRuntime: typeof assertDarwinStructuredRuntime;
  defer(work: () => Promise<void>): void;
  storeImages(images: readonly RuntimeImageUpload[]): StructuredImageRef[] | Promise<StructuredImageRef[]>;
  adoptPipelineAttemptFromSource?: typeof adoptPipelineAttemptFromSource;
  pipelineAttemptTargetForSource?: typeof pipelineAttemptTargetForSource;
  /** Task context of a server-attributed stage caller; historical lineage
      children are evidence of the stage and hold no stage of their own. */
  pipelineTaskIdsForCaller?(conversationId: string): readonly string[];
  /**
   * A grant the VIEWER itself elects for a launch it makes on its own timer
   * (issue #1086), rather than one derived from the request's session origin.
   *
   * It is a callback so it resolves here, at admission, from durable state at
   * the instant the grant is decided. Only an in-process caller can supply
   * one: `/api/spawn` calls {@link executeSpawnRequest} with no dependencies,
   * so no request body, header or query reaches this seam. `sessionClass` is
   * checked against the classes admission accepts internally, so a future
   * caller cannot invent one, and the servers are re-bounded by the global
   * grantable set before use — the seam can only narrow.
   *
   * The class decides the launch's WHOLE capability surface: the MCP list, the
   * plugin grant, and the durable display copy of the prompt all follow from
   * it, so a class that states an exact surface cannot then inherit a wider one
   * through the origin classifier.
   */
  internalGrant?(): { sessionClass: McpSessionClass; mcpServers: readonly string[] } | null;

  /** One verified SHA authorized by the server for an Update panel launch. */
  deployerGrant?(): DeployerGrantApproval | null;

  /** The activity dashboard's request ledger; never throws. */
  recordOperatorRequest?: typeof recordOperatorRequest;
  /** Whether an engine's command resolves and it has a signed-in account
      (#1876). A role-shaped launch onto an engine that is not ready is refused
      before any receipt exists; absent means no check. */
  engineReadiness?(engine: AgentEngine, project: string | null): EngineReadiness | Promise<EngineReadiness>;
  /** Why a Copilot launch cannot start here (the CLI is missing), or null.
      Injected by tests; production probes the binary. */
  copilotBinaryGap?(): string | null;
  /** Why an Antigravity launch cannot start here (the `agy` CLI is missing), or null. */
  antigravityBinaryGap?(): string | null;
  /** In-process autonomous callers recheck their admission hold under the
      account lock. Direct operator requests omit this callback. */
  autonomousAdmissionHeld?(): boolean;
  /** Trusted caller authorization, including replays and first-prompt delivery. */
  authorizeAutonomousLaunch?: import("./autonomousConversation").AutonomousLaunchGuard;
  /** Trusted autonomous custody requires the interruptible structured host. */
  autonomousStructured?: boolean;
  /** Trusted automatic target restriction, checked under the account lock
      immediately before a fresh launch receipt is reserved. */
  assertAccountAdmission?(accountId: string): void;
  /** Trusted context rotation uses subscription capacity and rechecks it at reservation. */
  seatRecovery?: boolean;
  /** The seat command supplies this identity outside the request body. */
  rotationIncumbent?: string;
  /** Only the seat intent can attest that a file carries the complete role. */
  seatRulesInFile?: boolean;
  /** Collect trusted caller evidence outside the account lease, then return a
      short guard commit. Catalog and credential identity are rechecked first. */
  assertLaunchReservation?(): void;
  prepareAccountAdmission?(accountId: string): AccountAdmissionCommit | Promise<AccountAdmissionCommit>;
}

class CuratorSpawnAdmissionError extends Error {
  constructor() { super("curator launches require an admitted live seat and delivered wake"); this.name = "CuratorSpawnAdmissionError"; }
}
class RuntimeImageStorageError extends Error {}
class AutonomousSpawnAdmissionHeldError extends Error {}

export const productionSpawnCommandDependencies: SpawnCommandDependencies = {
  registry: agentRegistry,
  resolveHealthySpawnAccount,
  resolveSpawnAccount: (engine, accountId) => accountManager.resolveSpawn(engine, accountId),
  resolvePinnedSpawnAdmission,
  preflightProtocol: account => account.engine === "codex" ? preflightCodexProtocol(account.env) : Promise.resolve(),
  runtimeHostClient,
  publishFilesRevision,
  spawnStructuredConversation,
  assertStructuredRuntime: assertDarwinStructuredRuntime,
  defer: deferSpawnWork,
  storeImages: storeRuntimeImages,
  adoptPipelineAttemptFromSource,
  pipelineAttemptTargetForSource,
  pipelineTaskIdsForCaller: (conversationId) => [...new Set(loadPipelines()
    .filter(pipeline => pipeline.runs.some(run => run.attempts.some(attempt =>
      !attempt.historical && attempt.conversationId === conversationId)))
    .flatMap(pipeline => pipeline.taskIds))],

  recordOperatorRequest,
  engineReadiness: (engine, project) => engine === "claude" || engine === "codex" || engine === "antigravity" ? engineReadinessAsync(engine, project) : "connected",
};

/** Record a request-bound pre-reservation refusal. The shared durable fence is
    the authoritative downstream evidence; if it cannot be written, recovery
    must retain unknown rather than trusting the HTTP error. */
export async function fenceSpawnAdmissionRejection(
  body: Record<string, unknown>,
  status: number,
  error: string,
  dependencies: Pick<SpawnCommandDependencies, "registry">,
): Promise<SpawnAdmissionFenceResult | null> {
  const clientAttemptId = typeof body.clientAttemptId === "string" ? body.clientAttemptId : null;
  if (!clientAttemptId || !/^[A-Za-z0-9_-]{8,128}$/.test(clientAttemptId)) return null;
  try {
    const registry = await prepareAgentRegistry(undefined, () => dependencies.registry());
    const requestDigest = spawnAdmissionBodyDigest(body);
    return await withAccountMutationLockAsync(() => recordSpawnAdmissionRejection({
      clientAttemptId,
      requestDigest,
      status,
      error,
    }, () => registry.spawnReceiptForClientAttempt(clientAttemptId)), { caller: "spawn refusal" });
  } catch {
    return null;
  }
}

interface SuggestResponse {
  dirs: string[];
  /** Working directory of the `src` transcript when one was requested. */
  cwd: string | null;
  /** Whether the recorded source directory currently exists. */
  cwdExists: boolean;
  /** The project of the home folder, where an agent with no project picked
      starts (`cwd: "~"`); null for a caller who may not start one there. */
  home: { project: string; displayName: string } | null;
  spawnTransport: "structured";
  imageInput: {
    claude: ReturnType<typeof runtimeImageCapability>;
    codex: ReturnType<typeof runtimeImageCapability>;
    copilot: ReturnType<typeof runtimeImageCapability>;
    antigravity: ReturnType<typeof runtimeImageCapability>;
  };
}

function addDir(dirs: string[], cwd: string | null, project: string): void {
  if (!cwd || dirs.includes(cwd)) return;
  if (project && projectForCwd(cwd) !== project) return;
  dirs.push(cwd);
}

function homeFolderProject(): SuggestResponse["home"] {
  const info = projectInfoFromCwd(admittedSpawnCwd("~"));
  return info ? { project: info.project, displayName: info.displayName } : null;
}

/** Recent real working directories to prefill the spawn dialog; the current
    project's transcripts rank first so its directory lands on top. `src` names
    a transcript whose own cwd must win — the handoff card inherits it. */
export async function spawnSuggestions(req: NextRequest): Promise<NextResponse<SuggestResponse>> {
  const project = req.nextUrl.searchParams.get("project") ?? "";
  const src = req.nextUrl.searchParams.get("src");
  const source = sourceCwdStatus(src);
  const conversations = (await listFiles())
    .filter((entry) => entry.path.endsWith(".jsonl") && (entry.root === "claude-projects" || entry.root === "codex-sessions"))
    .filter((entry) => !entry.path.includes(path.sep + "subagents" + path.sep))
    .sort((a, b) => Number(b.project === project) - Number(a.project === project) || b.mtime - a.mtime)
    .slice(0, SUGGEST_SCAN_LIMIT);

  // Resolve again after the catalog read: membership may change while it waits.
  const scope = requestWorkspaceScope(req);
  const readable = (cwd: string) => !scope || scope.owner || scope.canReadFile(projectForCwd(cwd));
  const srcCwd = source.cwd && readable(source.cwd) ? source.cwd : null;
  const cwdExists = srcCwd !== null && source.cwdExists;
  const dirs: string[] = srcCwd ? [srcCwd] : [];
  if (!srcCwd) {
    for (const cwd of projectDirectoryCandidates(project, SUGGEST_MAX)) if (readable(cwd)) addDir(dirs, cwd, project);
  }
  for (const entry of conversations) {
    if (dirs.length >= SUGGEST_MAX) break;
    if (project && entry.project !== project) continue;
    const cwd = headCwd(entry.path, { requireDir: true });
    if (cwd && readable(cwd)) addDir(dirs, cwd, project);
  }
  if (!dirs.length && (!scope || scope.owner)) dirs.push(os.homedir());
  const transport = spawnTransport();
  return NextResponse.json({
    dirs,
    cwd: srcCwd,
    cwdExists,
    home: !scope || scope.owner ? homeFolderProject() : null,
    spawnTransport: transport,
    imageInput: {
      claude: runtimeImageCapability("claude", true),
      codex: runtimeImageCapability("codex", codexModelSupportsImages(null)),
      /* ACP advertises `promptCapabilities.image` (CLI 1.0.87). */
      copilot: runtimeImageCapability("copilot", true),
      /* Antigravity ACP advertises `promptCapabilities.image` (`agy 1.5.13`). */
      antigravity: runtimeImageCapability("antigravity", true),
    },
  });
}

/**
 * Who launched this conversation, for the notice its turns send back
 * (docs/design/spawn-completion-notice.md §1). Never an agent's own claim:
 * the MCP binding stamps it from the server's caller attribution and reaches
 * this route on the operator capability, so the field is honoured only beside
 * a valid `mcp` service tag. An agent calling the route with its own
 * capability is its own launcher. Everyone else — the UI, the operator, the
 * pipeline engine — launches with no launcher, and nothing is sent back.
 */
export function spawnLauncherFor(
  req: Pick<NextRequest, "headers">,
  body: { launcherConversationId?: unknown; deployerLauncher?: unknown; notifyLauncher?: unknown },
  authenticatedCaller: AuthenticatedSpawnCaller | null,
): { value: SpawnLauncher | null } | { error: string } {
  if (body.notifyLauncher !== undefined && typeof body.notifyLauncher !== "boolean") {
    return { error: "notifyLauncher must be a boolean" };
  }
  const notify = body.notifyLauncher !== false;
  if (body.launcherConversationId !== undefined) {
    const service = internalServiceClaim(req);
    if (service.claim !== "valid" || service.service !== "mcp") {
      return { error: "launcherConversationId is set only by the Delegatus MCP server" };
    }
    if (typeof body.launcherConversationId !== "string" || !body.launcherConversationId.startsWith("conversation_")) {
      return { error: "launcherConversationId must name a conversation" };
    }
    return { value: { conversationId: body.launcherConversationId as SpawnLauncher["conversationId"], notify } };
  }
  if (authenticatedCaller?.kind === "agent") {
    return { value: { conversationId: authenticatedCaller.conversationId as SpawnLauncher["conversationId"], notify } };
  }
  return { value: null };
}

type SpawnCommandBody = { startContext?: unknown; engine?: unknown; model?: unknown; cwd?: unknown; prompt?: unknown; title?: unknown; images?: unknown; src?: unknown; parent?: unknown; parentConversationId?: unknown; effort?: unknown; effortBeforePersistent?: unknown; fast?: unknown; serviceTier?: unknown; inheritedServiceTier?: unknown; account?: unknown; accountId?: unknown; clientAttemptId?: unknown; taskId?: unknown; role?: unknown; roleParams?: unknown; confirm?: unknown; reviews?: unknown; allowSubagents?: unknown; mcpServers?: unknown; plugins?: unknown; project?: unknown; supersedes?: unknown; launcherConversationId?: unknown; deployerLauncher?: unknown; notifyLauncher?: unknown; ownerRelayHandoffOnly?: unknown };

export async function executeSpawnRequest(
  req: NextRequest,
  dependencies: SpawnCommandDependencies = productionSpawnCommandDependencies,
): Promise<NextResponse<SpawnResponse | ApiError>> {
  const rejection = rejectCrossOrigin(req);
  if (rejection) return rejection;

  let body: SpawnCommandBody;
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }

  return withSpawnDiagnostics(body?.clientAttemptId, () => executeParsedSpawnRequest(req, body, {
    ...dependencies,
    // Preserve the request's egress boundary even when a deferred driver invokes
    // its stored callback from a different asynchronous context.
    defer: work => dependencies.defer(bindSpawnDiagnostics(work)),
  }));
}

async function executeParsedSpawnRequest(req: NextRequest, body: SpawnCommandBody, dependencies: SpawnCommandDependencies): Promise<NextResponse<SpawnResponse | ApiError>> {
  /* Requested MCP grant (issue #739). A name outside the grantable bound is
     rejected here with 400, exactly like a rejected plugin, instead of being
     trimmed. Absence leaves the decision to policy; an explicit list — `[]`
     included — can only narrow what the session's origin already allows. */
  const mcpServers = normalizeSpawnMcpServers(body.mcpServers);
  if (!mcpServers.ok) return NextResponse.json({ error: mcpServers.error }, { status: 400 });
  const requestedMcpServers = body.mcpServers === undefined ? null : mcpServers.value;
  /* Requested plugin grant (issue #687). Absent leaves the decision to policy;
     `[]` is the operator's explicit opt-out for this root session. Anything
     outside the grantable set is rejected here, never trimmed silently. */
  const requestedPlugins = normalizeSpawnPlugins(body.plugins);
  if (!requestedPlugins.ok) return NextResponse.json({ error: requestedPlugins.error }, { status: 400 });

  /* The caller is established BEFORE the first refusal that writes a fence
     (#1641). The 403 itself still waits until after validation, so a stranger
     learns the ordinary refusal and no more — but an unauthenticated one can
     never burn another caller's downstream key. */
  const agentInitiated = isAgentInitiatedSpawn(req);
  let registryForCaller: ReturnType<SpawnCommandDependencies["registry"]> | null = null;
  let authenticatedCaller: AuthenticatedSpawnCaller | null = null;
  let authenticatedCallerError: { error: string; status?: number } | null = null;
  if (agentInitiated) {
    try {
      registryForCaller = await prepareAgentRegistry(req.signal, () => dependencies.registry());
      const caller = authenticatedAgentSpawnCaller(req, body.src, registryForCaller);
      if ("error" in caller) authenticatedCallerError = caller;
      else authenticatedCaller = caller;
    } catch (error) {
      authenticatedCallerError = {
        error: error instanceof Error ? error.message : String(error),
        status: 503,
      };
    }
  }
  /* Every pre-reservation refusal below records the request-bound fence, so a
     caller whose dispatch was interrupted can recover this exact key to a
     terminal NOT_EXECUTED instead of an indefinite unknown (#1641). */
  const refuse = async (error: string): Promise<NextResponse<ApiError>> => {
    if (!authenticatedCallerError) {
      await fenceSpawnAdmissionRejection(body as Record<string, unknown>, 400, error, dependencies);
    }
    return NextResponse.json({ error }, { status: 400 });
  };
  const lineageError = agentSpawnLineageError(req, body);
  if (lineageError) return refuse(lineageError);
  const launcher = spawnLauncherFor(req, body, authenticatedCaller);
  if ("error" in launcher) return refuse(launcher.error);
  if (body.allowSubagents !== undefined && typeof body.allowSubagents !== "boolean") {
    return NextResponse.json({ error: "allowSubagents must be a boolean" }, { status: 400 });
  }
  const role = resolveSpawnRole(body);
  if (!role.ok) return refuse(role.error);
  const reviewsError = mandatoryReviewsError(role.value?.role ?? null, body);
  if (reviewsError) return refuse(reviewsError);
  /* docs/design/model-sizing-tiers.md §2: an authenticated agent is judged by
     the runtime it runs on; the operator (no capability, or the operator's own)
     is the authority. MCP spawns are judged in the MCP binding, which knows the
     calling agent; they reach this route on the operator capability. */
  if (authenticatedCaller?.kind === "agent" && registryForCaller) {
    const sizing = spawnSizingRefusal({
      role: role.value,
      engine: body.engine,
      model: body.model,
      briefer: { kind: "agent", runtime: conversationRuntime(registryForCaller.readOnlySnapshot(), authenticatedCaller.conversationId) },
    });
    if (sizing) return refuse(sizing);
  }
  /* Reviewer isolation (#393): reviewer/verifier launch profiles always carry
     allowSubagents:false, so every engine denies native multi-agent tools on
     fresh launch, resume, and restart adoption. Even the operator lane cannot
     combine a denied role with subagent access. */
  if (role.value && isSpawnDeniedRole(role.value.role) && body.allowSubagents === true) {
    return NextResponse.json({ error: `${role.value.role} launches cannot enable subagents: reviewer and verifier sessions run every check in-session` }, { status: 400 });
  }
  const engine = body.engine === "claude" || body.engine === "codex" || body.engine === "copilot" || body.engine === "antigravity"
    ? (body.engine as AgentEngine)
    : (role.value?.config.engine ?? null);
  if (!engine) return NextResponse.json({ error: "engine must be claude, codex, copilot or antigravity" }, { status: 400 });
  let startContext;
  try { startContext = contextForStart(body); }
  catch (error) { return refuse((error as Error).message); }
  if (startContext && agentInitiated) return NextResponse.json({ error: "startContext requires a browser start" }, { status: 403 });
  if (startContext?.role && !mayReadStartMemory(req)) return NextResponse.json({ error: "Role memory requires owner access" }, { status: 403 });
  const diskCleaner = role.value?.role === "cleaner" && role.value.params.mode === "disk";
  if (diskCleaner && engine !== "codex") return refuse("disk cleaner requires the Codex read-only sandbox");
  if (diskCleaner && body.allowSubagents === true) return refuse("disk cleaner cannot enable subagents");
  /* #1876: a role's launch onto an engine nobody is signed in to is refused in
     words, before a receipt exists, and never moved onto the other engine. */
  const readinessCheck = role.value && (engine === "claude" || engine === "codex" || engine === "antigravity")
    ? dependencies.engineReadiness?.(engine, typeof body.project === "string" ? body.project : null) ?? "connected"
    : "connected";
  const readiness = readinessCheck instanceof Promise ? await readinessCheck : readinessCheck;
  if (role.value && (engine === "claude" || engine === "codex" || engine === "antigravity") && readiness !== "connected") {
    const refusal = { role: role.value.role, engine, reason: readiness };
    const error = engineNotConnectedMessage(refusal);
    if (!authenticatedCallerError) await fenceSpawnAdmissionRejection(body as Record<string, unknown>, 409, error, dependencies);
    return NextResponse.json({ error, code: ENGINE_NOT_CONNECTED, details: engineNotConnectedDetails(refusal) }, { status: 409 });
  }
  if (body.account !== undefined && body.account !== null && typeof body.account !== "string") return NextResponse.json({ error: "account must be a string or null" }, { status: 400 });
  if (body.account !== undefined && body.accountId !== undefined && body.account !== body.accountId) return NextResponse.json({ error: "account and accountId must agree" }, { status: 400 });
  const requestedAccount = body.account === undefined ? body.accountId : body.account ?? undefined;
  if (requestedAccount !== undefined && typeof requestedAccount !== "string") return NextResponse.json({ error: "accountId must be a string" }, { status: 400 });
  if (body.clientAttemptId !== undefined && (typeof body.clientAttemptId !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(body.clientAttemptId))) return NextResponse.json({ error: "clientAttemptId must be 8-128 URL-safe characters" }, { status: 400 });

  const reasoning = reasoningFromBody(engine, {
    ...body,
    model: body.model ?? role.value?.config.model ?? defaultModelFor(engine),
    effort: body.effort === undefined ? role.value?.config.effort : body.effort,
  });
  if (reasoning.error) return NextResponse.json({ error: reasoning.error }, { status: 400 });
  const selectedModel = modelFromBody({ model: body.model === undefined ? role.value?.config.model : body.model });
  if (selectedModel.error) return NextResponse.json({ error: selectedModel.error }, { status: 400 });
  // The account's own default model is known only after launch, so the mode needs a named one.
  const persistentRefused = persistentModelRefusal(engine, selectedModel.model, reasoning.effort);
  const effortBeforePersistent = rememberedEffort(engine, selectedModel.model, reasoning.effort, body.effortBeforePersistent);
  const rememberedMode = effortBeforePersistent ? { effortBeforePersistent } : {};
  if (persistentRefused) return NextResponse.json({ error: persistentRefused }, { status: 400 });
  if (body.model !== undefined && body.model !== null && selectedModel.model) {
    const validation = validateLaunchModel(engine, selectedModel.model);
    if ("error" in validation) return NextResponse.json({ error: validation.error }, { status: 400 });
  }

  const tierResolution = codexLaunchTier({ engine, model: selectedModel.model, fast: body.fast, serviceTier: body.serviceTier, inheritedServiceTier: body.inheritedServiceTier,
    roleDefault: role.value?.config.serviceTier, roleDefaultApplies: !!role.value && !role.value.explicitRuntime });
  if ("error" in tierResolution) return NextResponse.json({ error: tierResolution.error }, { status: 400 });
  let launchTier = tierResolution.tier;

  const userPrompt = typeof body.prompt === "string" ? (startContext?.clean ? body.prompt : body.prompt.trim()) : "";
  let prompt = roleSpawnPrompt(role.value, userPrompt, dependencies.seatRulesInFile);
  if (startContext?.rules.length && (engine === "copilot" || engine === "antigravity")) {
    prompt = [...startContext.rules, prompt].join("\n\n");
  }
  const { images, error: imageError } = collectImagePayloads(body);
  if (imageError) {
    return NextResponse.json({ error: imageError.error }, { status: imageError.status });
  }
  const explicitTitle = body.title === undefined ? null : durableSemanticTitle(
    typeof body.title === "string" ? body.title : null,
    120,
  );
  if (body.title !== undefined && !explicitTitle) {
    return NextResponse.json({ error: "title must be a semantic, non-placeholder string" }, { status: 400 });
  }
  const derivedTitle = firstMeaningfulPromptLine(userPrompt, 60)
    ? derivedSpawnTitle(role.value?.role ?? engine, userPrompt)
    : null;
  let transport: SpawnTransport;
  try {
    transport = dependencies.autonomousStructured ? "structured" : spawnTransport();
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
  try {
    dependencies.assertStructuredRuntime();
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 503 });
  }
  const gap = structuredSpawnGap({
    engine,
    model: selectedModel.model,
    hasImages: images.length > 0,
  })
    ?? (engine === "copilot" ? (dependencies.copilotBinaryGap ?? copilotBinaryGap)() : null)
    ?? (engine === "antigravity" ? (dependencies.antigravityBinaryGap ?? antigravityBinaryGap)() : null);
  if (gap) return NextResponse.json({ error: gap }, { status: 409 });

  const registry = registryForCaller ?? await prepareAgentRegistry(req.signal, () => dependencies.registry());
  const clientAttemptId = typeof body.clientAttemptId === "string" ? body.clientAttemptId : null;
  if (projectStartSeatOperation(clientAttemptId)) {
    try {
      if (!dependencies.projectStartAdmission) throw new Error("project start requires serving Viewer admission");
      dependencies.projectStartAdmission();
    } catch {
      return NextResponse.json({ error: "project start admission unavailable", code: "project_start_admission", admission: "refused" }, { status: 403 });
    }
  }
  const existingAttempt = clientAttemptId ? registry.spawnReceiptForClientAttempt(clientAttemptId) : null;
  const controlRequest = req.headers.get(CONTROL_REQUEST_HEADER);
  // Only the MCP service can attest which durable claim dispatched this launch.
  const requesterService = clientAttemptId && controlRequest && requestTime(controlRequest) !== null
    ? internalServiceClaim(req, { readOnly: true }) : null;
  const mcpDispatchId = requesterService?.claim === "valid" && requesterService.service === "mcp" ? controlRequest : null;
  if (existingAttempt?.mcpDispatchId && existingAttempt.mcpDispatchId !== mcpDispatchId) {
    return NextResponse.json({ error: "spawn attempt belongs to another request" }, { status: 409 });
  }
  if (!explicitTitle && !derivedTitle && !existingAttempt) {
    return NextResponse.json({ error: SPAWN_TITLE_REQUIRED_ERROR }, { status: 400 });
  }
  const launchTitle = explicitTitle
    ?? durableSemanticTitle(existingAttempt?.launchProfile.title, 120)
    ?? derivedTitle;
  if (!launchTitle) {
    return NextResponse.json({ error: SPAWN_TITLE_REQUIRED_ERROR }, { status: 400 });
  }

  if (agentInitiated && authenticatedCallerError) {
    return NextResponse.json({ error: authenticatedCallerError.error }, { status: authenticatedCallerError.status ?? 403 });
  }
  if (agentInitiated && body.allowSubagents === true && authenticatedCaller?.kind !== "operator") {
    return NextResponse.json({ error: "allowSubagents requires an authenticated Viewer operator spawn" }, { status: 403 });
  }
  const ownerRelayHandoffOnly = body.ownerRelayHandoffOnly === true;
  if (body.ownerRelayHandoffOnly !== undefined && typeof body.ownerRelayHandoffOnly !== "boolean")
    return NextResponse.json({ error: "ownerRelayHandoffOnly must be a boolean" }, { status: 400 });
  /* Explicit project ownership (issue #315): a deliberate operator decision,
     validated here and admitted as the conversation's durable projectOwnership.
     Sidebar selection or worker-initiated spawns never create ownership. */
  let explicitProject: string | null = null;
  let legatusServiceLaunch = false;
  if (body.project !== undefined && body.project !== null) {
    explicitProject = typeof body.project === "string" ? validExplicitProject(body.project) : null;
    if (!explicitProject) return NextResponse.json({ error: "project must be a valid project key" }, { status: 400 });
    if (isLegatusProject(explicitProject)) {
      const claim = internalServiceClaim(req, { readOnly: true });
      if (claim.claim !== "valid" || claim.service !== "orchestrator"
        || explicitProject !== localLegatusProject() || body.role !== "legatus" || body.taskId != null) {
        return NextResponse.json({ error: "the service project belongs to the Legatus seat" }, { status: 403 });
      }
      legatusServiceLaunch = true;
    }
    if (agentInitiated && authenticatedCaller?.kind !== "operator") {
      return NextResponse.json({ error: "explicit project requires an authenticated Viewer operator spawn" }, { status: 403 });
    }
  }

  /* Supersedence admission (issue #383): the spawn terminally retires the
     named predecessor once it settles. The reference must resolve, a spawn
     can never supersede a conversation whose chain still ends live (the 409
     names it so the caller can redirect), and the durable edge itself commits
     only at settlement inside the registry. */
  let supersedesConversationId: `conversation_${string}` | null = null;
  if (body.supersedes !== undefined && body.supersedes !== null) {
    if (typeof body.supersedes !== "string" || !body.supersedes.trim()) {
      return NextResponse.json({ error: "supersedes must name a conversation id or transcript path" }, { status: 400 });
    }
    const reference = body.supersedes.trim();
    const predecessor = reference.startsWith("conversation_")
      ? registry.conversation(reference as `conversation_${string}`)
      : registry.conversationForPath(reference);
    if (!predecessor) {
      return NextResponse.json({ error: "supersedes does not resolve to a known conversation" }, { status: 404 });
    }
    const liveTail = registry.supersedenceConflict(predecessor.id);
    if (liveTail) {
      return NextResponse.json({
        error: `supersedes conflicts with the live conversation ${liveTail}`,
        successorConversationId: liveTail,
      }, { status: 409 });
    }
    supersedesConversationId = predecessor.id;
  }

  const rawCwd = typeof body.cwd === "string" ? body.cwd.trim() : "";
  if (!rawCwd) return NextResponse.json({ error: "working directory is required" }, { status: 400 });
  const cwd = admittedSpawnCwd(rawCwd);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(cwd);
  } catch {
    return NextResponse.json({ error: `directory does not exist: ${cwd}` }, { status: 400 });
  }
  if (!stat.isDirectory()) {
    return NextResponse.json({ error: `not a directory: ${cwd}` }, { status: 400 });
  }
  if (startContext?.repository && fs.realpathSync(cwd) === fs.realpathSync(os.homedir())) {
    return refuse("Repository instructions are unavailable in the home folder");
  }
  const contextProfile = startContext ? { startContext, project: explicitProject ?? projectForCwd(cwd) } : {};
  let relatedAuthority: (string | null)[] = [];
  let workspacePrincipal: WorkspacePrincipal | null = null;
  let workspaceAccountId: string | null = null;
  let grantsTelegram = false;
  const authorizeLaunch = (receipt: SpawnReceipt | null = existingAttempt) => {
    dependencies.projectStartAdmission?.();
    if (startContext?.role && !mayReadStartMemory(req)) {
      throw new TeamError("workspace_forbidden", "Role memory requires owner access", 403);
    }
    if (grantsTelegram && spawnActor.kind === "member") {
      const member = existingTeamStore()?.member(spawnActor.memberId);
      if (member?.role !== "owner" || member.status !== "active")
        throw new TeamError("telegram_owner_required", "telegram MCP requires the installation owner's grant", 403);
    }
    if (workspacePrincipal) {
      const allows = workspacePrincipalAccess(workspacePrincipal);
      const cwdProject = projectForCwd(cwd);
      if ((!legatusServiceLaunch && !allows(explicitProject ?? cwdProject))
        || !allows(cwdProject) || !allows(projectForCwd(fs.realpathSync(cwd)))) {
        throw new TeamError("workspace_forbidden", "workspace access denied", 403);
      }
    }
    if (workspacePrincipal && engine !== "copilot" && engine !== "antigravity" && (receipt?.accountId ?? workspaceAccountId)) {
      const project = explicitProject ?? projectForCwd(cwd);
      const allowed = allowedAccountIdsForProject(project, engine);
      const selected = (receipt?.accountId ?? workspaceAccountId)!;
      if (allowed && !allowed.includes(selected)) throw new ProjectAccountRefusedError({ kind: "not_allowed", accountId: selected, allowedAccountIds: allowed }, engine, project);
    }
    assertProactiveTaskExecution([...(typeof body.taskId === "string" ? [body.taskId] : []),
      ...(receipt?.failureReporting?.taskIds ?? []),
      ...proactiveConversationTaskIds([...relatedAuthority, receipt?.conversationId,
        authenticatedCaller?.kind === "agent" ? authenticatedCaller.conversationId : null, supersedesConversationId], registry)]);
    if (role.value?.role === "curator") {
      const pass = machinePassAuthority();
      const project = canonicalProject(explicitProject ?? projectForCwd(cwd) ?? "");
      if (!dependencies.authorizeAutonomousLaunch || !clientAttemptId || !pass || pass.id !== clientAttemptId
        || canonicalProject(pass.project) !== project) throw new CuratorSpawnAdmissionError();
    }
    dependencies.authorizeAutonomousLaunch?.();
  };
  /* Who started this agent (sign-in-and-team §7.2): in team mode a person
     needs a member session, and the audit names them once the launch exists. */
  const spawnActor = teamActor(req);
  const anonymousSpawn = refuseAnonymous(spawnActor);
  if (anonymousSpawn) return anonymousSpawn;
  const taskError = spawnTaskProjectError(body.taskId, cwd);
  if (taskError) return NextResponse.json({ error: taskError }, { status: 400 });
  const recordsDirectOperatorActivity = directOperatorActivityAuthority(req).ok;
  if (recordsDirectOperatorActivity && !clientAttemptId) {
    return NextResponse.json({ error: "clientAttemptId is required for direct operator spawn" }, { status: 400 });
  }
  if (recordsDirectOperatorActivity) {
    const project = explicitProject ?? projectForCwd(cwd);
    if (!project) {
      return NextResponse.json({ error: "project could not be resolved for direct operator spawn" }, { status: 400 });
    }
    dependencies.recordOperatorRequest?.(req, { kind: "spawn", idempotencyKey: `spawn:${clientAttemptId!}`, project });
  }
  try {
    /* Materialization changes files and the index, so admit the caller and
       task first. Compose before receipts, digests, or deferred delivery. */
    // Clean messages must fit verbatim. Reject before the oversized-message
    // fallback can write a file and replace the question with an excerpt.
    if (startContext?.clean) assertStructuredTextEnvelope(prompt);
    prompt = await composeStructuredFirstMessage(prompt, cwd);
    assertStructuredTextEnvelope(prompt);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const status = error instanceof StructuredEnvelopeTooLargeError ? 413 : 422;
    /* Nothing is reserved yet, which 409 would not say: the draft card reads it
       as a conflict that may have left a worker alive. As for the account refusals below, only an MCP
       dispatch needs a fence to read as not started; others replay this key. */
    if (mcpDispatchId && clientAttemptId && !existingAttempt) {
      await fenceSpawnAdmissionRejection(body as Record<string, unknown>, status,
        `${message} No launch was reserved under this attempt, so a new request is safe.`, dependencies);
    }
    return NextResponse.json({ error: message }, { status });
  }

  let launchId: string | null = null;
  let queuedPinnedAttempt = false;
  try {
    const deterministicTitleReplay = body.title === undefined || explicitTitle === derivedTitle;
    const identityWaveTitleReplay = existingAttempt?.identityWaveTitleBackfill === true
      && deterministicTitleReplay;
    const requestProfileTitle = identityWaveTitleReplay
      ? durableSemanticTitle(existingAttempt.launchProfile.title, 120) ?? launchTitle
      : launchTitle;
    const lineage = await resolveSpawnLineageOffLoop(spawnLineageSelectorForCaller(authenticatedCaller, {
      ...body,
      role: role.value?.role,
    }), registry);
    const parent = lineage.parent;
    const reviewedConversationId = lineage.reviewed?.conversationId ?? null;
    relatedAuthority = [parent?.conversationId ?? null, reviewedConversationId];
    /* An authenticated agent caller always resolves its own conversation as
       parent; failure here means broken caller identity. An operator-capability
       caller without src proceeds as a silent root (#341) — the API lane now
       matches the UI lane's unmatched-caller fallback. */
    if (agentInitiated && authenticatedCaller?.kind === "agent" && !parent) {
      return NextResponse.json({ error: AGENT_SPAWN_LINEAGE_ERROR }, { status: 400 });
    }
    /* Parent attribution (#341): an explicit body selector wins and is
       recorded as such; an agent-lane parent that stood alone on the
       authenticated caller conversation is durably marked inferred. */
    const bodyCarriedSelector = authenticatedCaller?.kind === "agent"
      /* Agent lane: only the caller-verified `src` counts as explicit — other
         body selectors are ignored by the lane and never chose this parent. */
      ? typeof body.src === "string" && Boolean(body.src.trim())
      : (typeof body.src === "string" && Boolean(body.src.trim()))
        || (typeof body.parent === "string" && Boolean(body.parent.trim()))
        || body.parentConversationId !== undefined
        /* A UI/operator reviewer without src parents on the reviewed
           conversation — that selector also came from the request body. */
        || (typeof body.reviews === "string" && Boolean(body.reviews.trim()));
    const parentSource = parent ? (bodyCarriedSelector ? "explicit" as const : "inferred-caller" as const) : null;
    const parentConversationId = parent?.conversationId ?? null;
    if (ownerRelayHandoffOnly && (dependencies.autonomousStructured !== true
      || !ownerRelayHandoffSpawnAuthorized(typeof body.clientAttemptId === "string" ? body.clientAttemptId : null)
      || body.allowSubagents === true || requestedPlugins.value?.length
      || requestedMcpServers && requestedMcpServers.some(name => name !== "viewer"))) {
      return NextResponse.json({ error: "owner relay handoff spawn is not authorized or exceeds its tool grant" }, { status: 403 });
    }
    const pipelineSourceConversationId = typeof body.src === "string" && body.src.trim()
      ? parentConversationId
      : null;
    const parentSessionKey = parent?.sessionKey ?? null;
    const parentArtifactPath = parent?.artifactPath ?? null;
    const requestedTelegram = requestedMcpServers?.includes("telegram") === true;
    const parentRecord = parentConversationId
      ? registry.conversation(parentConversationId as `conversation_${string}`)
      : null;
    const parentProfile = parentRecord?.generations.at(-1)?.launchProfile;
    const team = existingTeamStore();
    workspacePrincipal = existingAttempt?.launchProfile.workspace ?? (dependencies.workspacePrincipal !== undefined ? dependencies.workspacePrincipal
      : spawnActor.kind === "member" && team
        ? memberWorkspacePrincipal(team, spawnActor.memberId, explicitProject ?? projectForCwd(cwd))
        : turnWorkspacePrincipal((id: string) => registry.conversation(id as `conversation_${string}`), authenticatedCaller?.kind === "agent"
          ? authenticatedCaller.conversationId : launcher.value?.conversationId ?? pipelineSourceConversationId ?? parentConversationId));
    authorizeLaunch();
    // A replay must retain the guarded workspace and its disk-mode identity.
    if (diskCleaner && existingAttempt && (existingAttempt.agentRole !== "cleaner" || !guardedDiskCleanerProfile(existingAttempt.launchProfile))) {
      return NextResponse.json({ error: "disk cleaner cannot reuse a writable launch" }, { status: 409 });
    }
    const member = spawnActor.kind === "member" ? team?.member(spawnActor.memberId) : null;
    // Browser origin and project access do not confer an installation connector.
    const telegramRestricted = Boolean(workspacePrincipal)
      || (spawnActor.kind === "member" && (member?.role !== "owner" || member.status !== "active"))
      || (spawnActor.kind === "agent" && authenticatedCaller?.kind !== "agent");
    if (requestedTelegram && telegramRestricted)
      return refuse("telegram MCP requires the installation owner's grant");
    const seatParent = parentRecord?.agentRole === "orchestrator"
      && parentRecord.delegationDepth === 0
      && parentProfile?.parentConversationId == null
      && !parentProfile?.workspace
      && parentProfile?.mcpServers.includes("telegram") === true;
    const seatLaunch = role.value?.role === "orchestrator" && !parentConversationId
      && authenticatedCaller?.kind !== "agent";
    const sessionOrigin = sessionOriginFor({
      origin: { kind: authenticatedCaller?.kind === "agent" ? "agent" : "operator" },
      parentConversationId,
      agentRole: role.value?.role ?? null,
    });
    const implicitRootTelegram = !telegramRestricted && requestedMcpServers === null && sessionOrigin === "operator-root";
    /* Whether Telegram is set up on this installation decides the grant. A
       connection that is down this minute changes nothing here: the launch
       repairs it, or the host starts without the tool and gets it back on a
       later start. Where Telegram is not set up the request is left out and
       the launch goes on. That is settled before the checks on who may hold
       the grant, because nothing is granted there and nothing is left to
       refuse. A replayed attempt keeps what its receipt recorded. */
    const telegramAvailable = (requestedTelegram || implicitRootTelegram) && telegramSetUp();
    const telegramLeftOut = requestedTelegram && (existingAttempt
      ? !existingAttempt.launchProfile.mcpServers.includes("telegram")
      : !telegramAvailable);
    const telegramWanted = requestedTelegram && !telegramLeftOut;
    if (telegramWanted && (engine === "copilot" || engine === "antigravity")) {
      return refuse(`telegram MCP is unsupported by the ${engine === "antigravity" ? "Antigravity" : "Copilot"} engine`);
    }
    if (telegramWanted && !existingAttempt && !seatLaunch && !seatParent && sessionOrigin === "delegated")
      return refuse("telegram MCP requires an operator-owned orchestrator seat parent");
    const requestedSeatGrant = requestedTelegram && seatParent;
    const telegramSeatGrant = requestedSeatGrant && !telegramLeftOut;
    if (telegramSeatGrant && authenticatedCaller?.kind === "agent"
      && authenticatedCaller.conversationId !== parentConversationId) {
      return refuse("telegram MCP requires the orchestrator seat's own spawn capability");
    }
    const deployerService = body.deployerLauncher !== undefined && !existingAttempt
      ? internalServiceClaim(req, { readOnly: true }) : null;
    /* Session origin, and with it every grant this launch receives: an
       operator-launched root session is one with no agent caller, no lineage
       parent and no role preset. Plugins (#687) and MCP servers (#739) read the
       same classification, so a session cannot be a root for one and delegated
       for the other. */
    /* A Viewer-internal session class (#1086) REPLACES the origin defaults
       rather than adding to them: a report run whose grant has been revoked
       gets the baseline even though its launch would otherwise classify as an
       operator root. Only an in-process dependency can name it, and only a
       class listed here is honoured. */
    const internalGrant = dependencies.internalGrant?.() ?? null;
    const reportClassGrant = internalGrant?.sessionClass === SCHEDULED_REPORT_SESSION_CLASS
      ? internalGrant
      : null;
    /* An operator root carries the Computer Use grant by default; every
       delegated launch carries none, and the request can only narrow that. The
       report class carries none either: it names an exact capability surface,
       and a plugin is a channel outside it. */
    const plugins = startContext?.clean ? [] : reportClassGrant
      ? [...SCHEDULED_REPORT_PLUGINS]
      : ownerRelayHandoffOnly ? [] : pluginAllowlistForSession({
        engine,
        origin: sessionOrigin,
        requested: requestedPlugins.value,
      });
    /* A seat carries the operator's connector, and an explicit child request
       may receive that same grant from the seat. All other delegated launches
       keep the Viewer baseline. This is the request as it was asked, which is
       what an attempt is matched by when it is replayed; the launch itself
       takes {@link grantedServers}. */
    const requestedServers = ownerRelayHandoffOnly || telegramRestricted ? ["viewer"]
      : requestedTelegram && (existingAttempt || (telegramLeftOut && !reportClassGrant))
      ? grantedMcpServers(requestedMcpServers ?? [])
      : existingAttempt && implicitRootTelegram && !reportClassGrant
      ? existingAttempt.launchProfile.mcpServers
      : implicitRootTelegram && (!telegramAvailable || engine === "copilot" || engine === "antigravity")
      ? ["viewer"]
      : reportClassGrant
      ? grantedMcpServers(reportClassGrant.mcpServers)
      : (seatLaunch || requestedSeatGrant) && requestedTelegram
        ? grantedMcpServers(requestedMcpServers)
      : mcpServersForSession({ origin: sessionOrigin, requested: requestedMcpServers });
    const grantedServers = telegramLeftOut ? requestedServers.filter((name) => name !== "telegram") : requestedServers;
    grantsTelegram = grantedServers.includes("telegram");
    const requestDigestForAccount = (accountId: string, preserveOperationalTitleReplay = false) => {
      const digests = spawnRequestDigests({
        ...(startContext ? { startContext } : {}),
        engine,
        cwd,
        model: selectedModel.model,
        effort: reasoning.effort,
        fast: reasoning.fast,
        ...(tierResolution.tier ? { serviceTier: tierResolution.tier, serviceTierSource: tierResolution.source! } : {}),
        accountId,
        role: role.value?.role ?? null,
        title: launchTitle,
        mcpServers: requestedServers,
        ...(plugins.length ? { plugins } : {}),
        ...(body.allowSubagents === true ? { allowSubagents: true } : {}),
        ...(ownerRelayHandoffOnly ? { ownerRelayHandoffOnly: true } : {}),
        ...(explicitProject ? { project: explicitProject } : {}),
        parent: spawnParentSelector({ parentConversationId: parentConversationId ?? undefined }),
        ...(reviewedConversationId ? { reviews: spawnParentSelector({ parentConversationId: reviewedConversationId }) } : {}),
        ...(supersedesConversationId ? { supersedes: spawnParentSelector({ parentConversationId: supersedesConversationId }) } : {}),
        prompt,
        images: images.map((image) => ({ mime: image.mime, digest: spawnContentDigest({ image: image.base64 }) })),
      });
      if (identityWaveTitleReplay) {
        return existingAttempt.requestDigest === digests.current ? digests.current : digests.withoutTitle;
      }
      if (preserveOperationalTitleReplay && existingAttempt) {
        return existingAttempt.requestDigest === digests.current ? digests.current : digests.withoutTitle;
      }
      const existingSemanticTitle = durableSemanticTitle(existingAttempt?.launchProfile.title, 120);
      if (!existingAttempt || !existingSemanticTitle || existingSemanticTitle === launchTitle) {
        return existingAttempt?.requestDigest === digests.current ? digests.current : digests.withoutTitle;
      }
      return digests.current;
    };
    const pipelineAttemptTarget = pipelineSourceConversationId && dependencies.pipelineAttemptTargetForSource
      ? dependencies.pipelineAttemptTargetForSource(pipelineSourceConversationId)
      : null;
    /* The durable display copy of the prompt is skipped for a report run
       (#1086): its prompt carries the operator's own analyst brief, which may
       name their private chats, and the issue's fence keeps registry rows down
       to status, window and error code. The board card still reads its title
       from the scanned transcript, whose first line names the run. */
    const launchDisplay = (!reportClassGrant && (userPrompt.trim() || images.length))
      ? { ["prompt"]: userPrompt, images: images.length, echo: prompt }
      : null;
    /* The explicit task of a band-local «+ Agent» (#1586): the only launch
       target the HTTP body alone knows. It rides on the reservation, where the
       registry validates it and commits the membership in the same step it
       uses for every other launch, so a task that does not exist aborts the
       launch before anything is actuated. */
    const explicitTaskIds = typeof body.taskId === "string" && body.taskId.trim() ? [body.taskId.trim()] : null;
    /* MCP stamps the launcher from its authenticated session, independently
       of lineage selectors. Resolve a stage helper's task context before its
       reservation; explicit targets win and a replay keeps its membership. */
    const taskIds = explicitTaskIds ?? (!existingAttempt && launcher.value
      ? dependencies.pipelineTaskIdsForCaller?.(launcher.value.conversationId)
      : null);
    /* Both a runnable launch and an explicit-account preflight failure reserve
       the same durable launch identity. Keep the request assembled at this
       seam so the terminal receipt retains the lineage, origin, grants and
       pipeline evidence a runnable receipt would carry. */
    const deployerTarget = [role.value?.role, role.value?.params, cwd, explicitProject] as const;
    const updatePanelGrant = dependencies.deployerGrant
      ? attestUpdatePanelGrant(dependencies.deployerGrant(), ...deployerTarget) : null;
    if (dependencies.deployerGrant && !updatePanelGrant) {
      return NextResponse.json({ error: "The Update panel deploy grant does not match this launch" }, { status: 409 });
    }
    const canonicalSpawnRequest = (
      accountId: string,
      launchProfile: ReturnType<typeof emptyLaunchProfile>,
      requestDigest: string,
      accountPin = requestedAccount !== undefined,
    ): SpawnRequest => ({
      engine,
      cwd,
      transport,
      accountId,
      accountPin,
      parentConversationId,
      parentSource,
      telegramSeatGrant,
      deployGrant: updatePanelGrant ?? (deployerService?.claim === "valid" && deployerService.service === "mcp"
        ? attestDeployerGrant(registry, body.deployerLauncher, ...deployerTarget) : null),
      parentSessionKey,
      parentArtifactPath,
      role: role.value?.role ?? null,
      reviewsConversationId: reviewedConversationId,
      explicitProject,
      supersedes: supersedesConversationId,
      supersedesReason: "recovery-spawn",
      liveChildrenCap: authenticatedCaller?.liveChildrenCap,
      /* Initiating origin (#393): the authenticated capability caller is the
         origin of agent-lane launches; same-origin UI and operator-capability
         launches are depth-0 roots. Lineage parents stay projection metadata. */
      origin: authenticatedCaller?.kind === "agent"
        ? { kind: "agent", conversationId: authenticatedCaller.conversationId }
        : { kind: "operator" },
      launcher: launcher.value,
      launchProfile,
      clientAttemptId,
      ...(mcpDispatchId ? { mcpDispatchId } : {}),
      scheduledCleanerRunId: scheduledCleanerRunProvenance(clientAttemptId, body),
      requestDigest,
      ...(taskIds?.length ? { taskIds } : {}),
      /* Durable launch DISPLAY payload (issue #614/#615): the RAW operator
         draft and canonical delivered echo persist through scan lag. */
      launchDisplay,
      /* Copilot is not a pipeline stage engine yet (design slice 4). */
      memberships: pipelineAttemptTarget && pipelineSourceConversationId && engine !== "copilot" ? [{
        kind: "pipeline",
        containerId: pipelineAttemptTarget.pipelineId,
        role: pipelineAttemptTarget.role,
        slot: `adopt:${pipelineAttemptTarget.stageId}:${requestDigest.slice(0, 24)}`,
        stageId: pipelineAttemptTarget.stageId,
        stageOrder: pipelineAttemptTarget.stageOrder,
        round: null,
        parentConversationId: pipelineSourceConversationId as `conversation_${string}`,
        runtime: {
          engine,
          model: launchProfile.model,
          effort: launchProfile.effort,
        },
      }] : [],
    });
    const signalOperatorLaunch = (receipt: SpawnReceipt) => {
      if (receipt.operatorLaunchWake?.state !== "pending") return;
      try { notifyLegatus(); }
      catch { console.error("[seat tick] operator launch notification failed; the wake is pending"); }
    };
    const preflightLaunchProfile = emptyLaunchProfile({
      ...contextProfile,
      cwd,
      model: selectedModel.model,
      effort: reasoning.effort,
      ...rememberedMode,
      fast: reasoning.fast,
      parentConversationId,
      allowSubagents: body.allowSubagents === true,
      mcpServers: grantedServers,
      plugins,
      title: requestProfileTitle,
      ...(explicitProject ? { project: explicitProject } : {}),
    });
    const beginAccountSpawnRequest = async (request: SpawnRequest, guard?: () => void) => {
      try { return await registry.beginSpawnRequestAsync(request, () => {
        // Both normal and pinned-account preflight reservations enter here.
        // Rechecks after reservation must still admit membership and replay.
        if (mcpDispatchId && clientAttemptId?.startsWith("mcp_spawn_")
          && (Date.now() >= requestTime(mcpDispatchId)! + SPAWN_ADMISSION_MS || registry.spawnAdmissionDecision(clientAttemptId))
          && !registry.spawnReceiptForClientAttempt(clientAttemptId)) {
          throw new SpawnAdmissionFenceConflictError();
        }
        dependencies.assertLaunchReservation?.();
        guard?.();
      }); }
      catch (error) {
        // Reservation and deferred task membership share the same retryable
        // admission response. Later launch failures keep their own handling.
        if (isRegistryWriterBusyError(error) || error instanceof FileTransactionBusyError) throw new AccountMutationBusyError();
        throw error;
      }
    };
    const terminalizePinnedAccountFailure = async (failure: unknown): Promise<NextResponse<SpawnResponse | ApiError>> => {
      if (isAccountAdmissionRetryable(failure)) throw failure;
      const accountId = requestedAccount as string;
      const reason = (failure instanceof Error ? failure.message : String(failure)).slice(0, 240);
      const begun = await beginAccountSpawnRequest(canonicalSpawnRequest(
        accountId,
        preflightLaunchProfile,
        /* The digest binds this terminal preflight to the same canonical public
           launch identity as a runnable request. Prompt and image bytes enter
           durable identity only through one-way hashes. */
        requestDigestForAccount(accountId),
      ));
      if (begun.kind === "conflict") {
        return NextResponse.json({ error: "spawn attempt conflicts with its original request" }, { status: 409 });
      }
      if (begun.kind === "created") {
        await registry.failStructuredSpawnOffLoop(begun.receipt.launchId, reason, { announce: false });
      }
      const receipt = registry.readOnlySnapshot().receipts[begun.receipt.launchId] ?? begun.receipt;
      return NextResponse.json(spawnResponseForReceipt(receipt, receipt.artifactPath, {
        structured: true,
      }));
    };
    if (existingAttempt
      && requestedAccount !== undefined
      && existingAttempt.accountPin
      && (existingAttempt.state === "failed" || existingAttempt.state === "conflicted")) {
      return await terminalizePinnedAccountFailure(
        new Error(existingAttempt.error ?? "the requested account is not available for this launch"),
      );
    }
    const requestedAccountId = typeof requestedAccount === "string" ? requestedAccount : null;
    // Automatic account selection uses the target project's pool and capacity
    // at the account seam. An advertised pin also enforces that pool here.
    const spawnProject = explicitProject ?? projectForCwd(cwd);
    const assertRequestedAccountBinding = (): void => {
      // The advertised account pin follows pipeline policy; accountId retains
      // the operator's legacy override contract.
      if (engine === "copilot" || engine === "antigravity") return;
      const named = workspacePrincipal ? requestedAccountId : typeof body.account === "string" ? body.account : null;
      if (!named) return;
      const allowedAccountIds = allowedAccountIdsForProject(spawnProject, engine);
      /* A member picks from the list they were shown. Where the project has
         none, naming an account is refused before any account is read. */
      if (workspacePrincipal && allowedAccountIds === null) {
        throw new MemberAccountRefusedError({ kind: "no_account_list" }, engine, named, spawnProject ?? "");
      }
      if (allowedAccountIds !== null && !allowedAccountIds.includes(named)) {
        throw new ProjectAccountRefusedError({ kind: "not_allowed", accountId: named, allowedAccountIds }, engine, spawnProject);
      }
    };
    let account: HealthySpawnAccountResolution;
    const ranking = dependencies.seatRecovery ? "seat-recovery" : undefined;
    const incumbentId = () => {
      if (!ranking || !dependencies.rotationIncumbent || !requestedAccountId) return null;
      const incumbent = registry.conversation(dependencies.rotationIncumbent as `conversation_${string}`);
      return incumbent?.engine === engine ? incumbent.generations.at(-1)?.accountId : null;
    };
    /* Operator decision, 2026-12-19: a launch that names a Claude account which
       cannot start is refused, never started on another Claude account, and
       the operator is asked in a decision form (one per project and account
       while it is open). The answer goes back to the agent that asked. */
    const refuseClaudePin = async (reason: string, problem: "limit" | "login" | null) => {
      if (spawnProject && problem) requestClaudeAccountDecision({ work: { kind: "launch", project: spawnProject,
        requesterConversationId: authenticatedCaller?.kind === "agent" ? authenticatedCaller.conversationId : null,
        title: String(requestProfileTitle ?? "").slice(0, 200) }, accountId: requestedAccountId!, problem });
      /* The receipt keeps 240 characters, so the cause is cut short first. */
      return await terminalizePinnedAccountFailure(new Error(`Claude account ${requestedAccountId} cannot start this launch (${reason.slice(0, 40)}). `
        + `Delegatus never starts it on another Claude account; sign in again or pass another accountId.${problem ? " Operator asked in a form." : ""}`));
    };
    try {
      assertRequestedAccountBinding();
      account = existingAttempt && existingAttempt.accountId !== null && !(existingAttempt.accountPin && requestedAccountId)
        ? dependencies.resolveSpawnAccount(existingAttempt.engine, existingAttempt.accountId)
        : await dependencies.resolveHealthySpawnAccount(engine, requestedAccount, spawnProject, selectedModel.model,
          launchTier ? { id: launchTier, model: selectedModel.model!, required: tierResolution.required } : undefined, ranking, incumbentId(),
          // A retry is answered from its receipt; the host asks again before it starts anything.
          ...(reasoning.effort === PERSISTENT_EFFORT && !existingAttempt ? [reasoning.effort] : []));
    } catch (error) {
      if (isAccountAdmissionRetryable(error)) throw error;
      /* The record needs the operator, and until it gets them this launch
         selects nothing. A conflict, not a server fault: the request is well
         formed and the state it addresses is what is wrong — the same answer
         the reseat, the binding route and the task launch give for the same
         record, so one repair clears all of them. */
      if (error instanceof CodexServiceTierUnavailableError) {
        /* A member's automatic pick on a project with no account list chooses
           among accounts they are not shown, so the refusal names none. */
        const hidden = workspacePrincipal && engine !== "copilot" && engine !== "antigravity" && selectedModel.model && launchTier && accountsHiddenFromMember(spawnProject, engine);
        return NextResponse.json({ error: hidden ? hiddenAccountsTierRefusal(selectedModel.model!, launchTier!) : error.message, code: error.code }, { status: 409 });
      }
      if (error instanceof PersistentModeUnavailableError) {
        return NextResponse.json({ error: error.message, code: error.code }, { status: 409 });
      }
      if (error instanceof AccountProjectBindingsUnreadableError) {
        return NextResponse.json({ error: error.message }, { status: 409 });
      }
      /* A boundary somebody drew, answered as a boundary: the pin the project
         forbids, and the pool with no account left to launch on. Answered
         before any receipt exists, so there is nothing for a retry to replay
         onto an account this project does not allow. */
      if (error instanceof ProjectAccountRefusedError || error instanceof MemberAccountRefusedError) {
        return projectAccountRefusedResponse(error, spawnProject, !!workspacePrincipal && engine !== "copilot" && engine !== "antigravity" && accountsHiddenFromMember(spawnProject, engine));
      }
      /* A Copilot or Antigravity launch with no account set up, or naming one that is gone. */
      if (error instanceof NoCopilotAccountError || error instanceof UnknownCopilotAccountError
        || error instanceof NoAntigravityAccountError || error instanceof UnknownAntigravityAccountError) {
        return NextResponse.json({ error: error.message }, { status: 409 });
      }
      const concealedHealth = hiddenNoHealthyAccountResponse(error, spawnProject, !!workspacePrincipal && engine === "claude" && accountsHiddenFromMember(spawnProject, engine));
      if (concealedHealth) return concealedHealth;
      if (requestedAccount === undefined) throw error;
      if (engine === "claude" && requestedAccountId) {
        try {
          const pinned = dependencies.resolveSpawnAccount(engine, requestedAccountId);
          const admission = await (dependencies.resolvePinnedSpawnAdmission ?? resolvePinnedSpawnAdmission)(engine, pinned, selectedModel.model);
          if (admission.kind === "retry-at" || admission.kind === "admissible") {
            account = { ...pinned, admission, requestedAdmission: admission };
          } else {
            return await refuseClaudePin(error instanceof Error ? error.message : String(error),
              admission.reason === "hard-limit" ? "limit" : admission.reason === "auth-failed" ? "login" : null);
          }
        } catch (fallbackError) {
          if (isAccountAdmissionRetryable(fallbackError)) throw fallbackError;
          return await terminalizePinnedAccountFailure(error);
        }
      } else {
        return await terminalizePinnedAccountFailure(error);
      }
    }
    const requestedRetryAt = requestedAccountId && account.requestedAdmission?.kind === "retry-at"
      ? account.requestedAdmission.retryAt
      : null;
    const retryDeadline = requestedRetryAt ? Date.parse(requestedRetryAt) : Number.NaN;
    const queuedUntil = Number.isFinite(retryDeadline) && retryDeadline > Date.now()
      ? new Date(retryDeadline).toISOString()
      : null;
    queuedPinnedAttempt = Boolean(queuedUntil && requestedAccountId);
    if (tierResolution.tier && account.serviceTier === null) launchTier = null;
    if (queuedUntil && requestedAccountId) {
      account = dependencies.resolveSpawnAccount(engine, requestedAccountId);
    }
    if (typeof body.account === "string" && account.accountId !== body.account) {
      return await terminalizePinnedAccountFailure(new Error("the requested account is unavailable for this launch"));
    }
    const pinFallback = Boolean(requestedAccountId && !queuedUntil && account.accountId !== requestedAccountId);
    if (pinFallback && engine === "claude") {
      const refused = account.requestedAdmission;
      return await refuseClaudePin(refused?.kind === "unavailable" ? refused.reason : "the account is not available",
        refused?.kind !== "unavailable" ? null : refused.reason === "hard-limit" ? "limit" : refused.reason === "auth-failed" ? "login" : null);
    }
    /* Idempotency binds the caller's requested account even when policy
       degrades that pin to a fallback account. A replay can therefore recover
       the admitted fallback while a changed pin still conflicts. */
    if (existingAttempt) launchTier = existingAttempt.launchProfile.serviceTier ?? null;
    const digest = requestDigestForAccount(
      typeof requestedAccount === "string" ? requestedAccount : account.accountId,
      pinFallback || queuedUntil !== null,
    );
    const specForAccount = (
      launchAccount: HealthySpawnAccountResolution,
      title: string | null,
    ) => {
      const specBase = freshSpecFor(engine, cwd, {
        ...(diskCleaner || ownerRelayHandoffOnly ? { readOnly: true } : {}),
        ...(engine === "codex" ? { omitSkillsInstructions: sessionOrigin === "delegated" } : {}),
        model: selectedModel.model,
        effort: reasoning.effort,
        replaysAdmission: existingAttempt !== null,
        fast: launchTier ? !["default", "standard"].includes(launchTier) : reasoning.fast,
        serviceTier: launchTier,
        codexHome: engine === "codex" ? launchAccount.home : null,
        claudeConfigDir: engine === "claude" ? launchAccount.home : null,
        claudeProjectsDir: engine === "claude" ? launchAccount.transcriptRoot : null,
        allowSubagents: body.allowSubagents === true,
        mcpServers: grantedServers,
        deferClaudeSpawnPolicy: true,
      });
      const permissionMode = engine === "claude" || engine === "copilot" || engine === "antigravity"
        ? structuredClaudePermissionMode(specBase.launchProfile?.permissionMode, {
          agentInitiated,
          operatorAuthenticated: authenticatedCaller?.kind === "operator",
          roleSpawn: Boolean(role.value),
        })
        : specBase.launchProfile?.permissionMode;
      return {
        ...specBase,
        launchProfile: emptyLaunchProfile({
          ...(specBase.launchProfile ?? {}),
          ...contextProfile,
          ...(diskCleaner || ownerRelayHandoffOnly ? { sandbox: "restricted", permissionMode: "never" } : {}),
          ...(ownerRelayHandoffOnly ? { ownerRelayHandoffOnly: true } : {}),
          ...rememberedMode,
          cwd,
          parentConversationId,
          ...(workspacePrincipal ? { workspace: workspacePrincipal } : {}),
          allowSubagents: ownerRelayHandoffOnly ? false : body.allowSubagents === true,
          mcpServers: grantedServers,
          plugins,
          permissionMode,
          title: title ?? requestProfileTitle,
          ...(role.value ? { agentMemoryRoleParams: role.value.params } : {}),
          ...(explicitProject ? { project: explicitProject } : {}),
        }),
      };
    };
    const queuedTitle = queuedUntil
      ? queuedPinnedSpawnTitle(prefersUkrainian(req) ? "uk" : "en", queuedUntil)
      : null;
    const pinTitle = pinFallback ? pinFallbackTitle(req) : null;
    // The command below is built without waiting, from what this executable just answered.
    if (reasoning.effort === PERSISTENT_EFFORT && !existingAttempt) await readCodexCliVersion({ binary: resolveCodexBinary(), fresh: true });
    let spec: ReturnType<typeof specForAccount>;
    try { spec = specForAccount(account, pinTitle); }
    catch (error) {
      if (!(error instanceof PersistentModeUnavailableError)) throw error;
      return NextResponse.json({ error: error.message, code: error.code }, { status: 409 });
    }
    workspaceAccountId = account.accountId;
    /* The receipt keeps the caller's requested account as durable routing
       authority. The separate account context below owns this generation's
       actual launch, so a degraded fallback cannot silently rebind the pin. */
    const receiptAccountId = pinFallback && typeof requestedAccount === "string"
      ? requestedAccount
      : account.accountId;
    const admissionAccount = existingAttempt ? null : await accountProbeSnapshot(
      () => dependencies.resolveSpawnAccount(engine, account.accountId),
      { holder: "spawn catalog snapshot", caller: "spawn" },
    );
    if (!existingAttempt) {
      try { await dependencies.preflightProtocol?.(account); }
      catch (error) {
        const reason = hardenedRedact(error instanceof Error ? error.message : "protocol validation failed")
          .replace(/\s+/g, " ").trim().slice(0, 500);
        const fenced = await fenceSpawnAdmissionRejection(body as Record<string, unknown>, 409, reason, dependencies);
        if (fenced?.kind === "existing-receipt") {
          // The probe yielded before its refusal. A peer may already own this
          // exact request; the atomic fence returns that durable admission.
          const admittedAccount = typeof requestedAccount === "string" ? requestedAccount : fenced.receipt.accountId;
          const admittedDigest = admittedAccount ? requestDigestForAccount(admittedAccount, pinFallback || queuedUntil !== null) : digest;
          if (fenced.receipt.requestDigest !== admittedDigest) {
            return NextResponse.json({ error: "spawn attempt conflicts with its original request" }, { status: 409 });
          }
          authorizeLaunch(fenced.receipt);
          const response = spawnResponseForReceipt(fenced.receipt, fenced.receipt.artifactPath, { structured: true });
          return NextResponse.json(response, { status: spawnReplayStatus(response, true) });
        }
        return NextResponse.json({ error: reason, code: "codex_protocol_refused" }, { status: 409 });
      }
    }
    const commitAccountAdmission = existingAttempt ? undefined : await dependencies.prepareAccountAdmission?.(account.accountId);
    // Retry deferred membership without holding the registry writer. Keeping
    // the original reservation result also keeps responsibility for dispatch.
    const launchRequest = canonicalSpawnRequest(
      receiptAccountId,
      spec.launchProfile,
      digest,
      existingAttempt?.accountPin ?? (requestedAccount !== undefined),
    );
    const operatorLaunchProject = spawnProject && !isLegatusProject(spawnProject)
      && !body.src && !body.parent && !body.parentConversationId && !parentConversationId ? spawnProject : null;
    // Account selection and protocol checks can outlive the caller's approval.
    // Wait outside the writer. authorizeLaunch still fences the reservation.
    if (dependencies.authorizeAutonomousLaunch?.refresh) await dependencies.authorizeAutonomousLaunch.refresh();
    const begun = await beginAccountSpawnRequest(launchRequest, () => {
      authorizeLaunch();
      if (operatorLaunchProject) {
        // The writer admits this provenance alongside the original receipt.
        launchRequest.operatorLaunchWakeProject = directOperatorActivityAuthority(req).ok ? operatorLaunchProject : undefined;
      }
      assertRequestedAccountBinding();
      const autonomous = authenticatedCaller?.kind === "agent" || req.headers.get(VIEWER_AUTONOMOUS_SPAWN_HEADER) === "1";
      if ((dependencies.autonomousAdmissionHeld?.() || (autonomous && activeDrain()))
        && !(clientAttemptId && registry.spawnReceiptForClientAttempt(clientAttemptId))) throw new AutonomousSpawnAdmissionHeldError();
      if (!existingAttempt && clientAttemptId) {
        /* The validation endpoint may have fenced this exact downstream key
           while an older request was between validation and reservation. Both
           checks run under the same account lock, so a fence either precedes
           this reservation or observes the receipt that won before it. */
        const admissionFence = readSpawnAdmissionFence(clientAttemptId);
        if (admissionFence) {
          if (admissionFence.requestDigest === spawnAdmissionBodyDigest(body as Record<string, unknown>)) {
            throw new SpawnAdmissionFenceError(admissionFence);
          }
          throw new SpawnAdmissionFenceConflictError();
        }
      }
      if (!existingAttempt) {
        const current = admissionAccount!.account;
        if (accountsCollectionRevision() !== admissionAccount!.revision
          || accountProbeIdentity(current) !== admissionAccount!.identity
          || current.accountId !== account.accountId || current.kind !== account.kind
          || current.home !== account.home || current.transcriptRoot !== account.transcriptRoot) {
          throw new AccountAdmissionChangedError();
        }
        if (ranking && (engine === "claude" || engine === "codex")) {
          const selection = selectProjectAccount({ project: spawnProject, engine, model: selectedModel.model,
            accounts: [{ id: account.accountId, authPresent: true }], observations: registry.quotaObservations(engine),
            bindings: accountProjectBindings(), requestedId: account.accountId, incumbentId: incumbentId(), requireCapacity: true, ranking });
          if (selection.kind !== "available") throw new ProjectAccountRefusedError(selection, engine, spawnProject);
        }
        dependencies.assertAccountAdmission?.(account.accountId);
        commitAccountAdmission?.({ guardOnly: !accountMutationHeld() });
      }
    });
    if (begun.kind === "conflict") return NextResponse.json({ error: "spawn attempt conflicts with its original request" }, { status: 409 });
    if (begun.kind === "created" && requestedTelegram && !telegramLeftOut && !begun.receipt.launchProfile.mcpServers.includes("telegram")) {
      const reason = "telegram MCP grant was revoked during spawn admission";
      await registry.failStructuredSpawnOffLoop(begun.receipt.launchId, reason, { announce: false });
      return refuse(reason);
    }
    if (begun.kind === "created" && requestedTelegram && begun.receipt.telegramSeatGrant
      && !isCurrentOperatorSeat(begun.receipt.parentConversationId ?? "", registry)) {
      const reason = TELEGRAM_SEAT_INACTIVE_BEFORE_LAUNCH;
      await registry.failStructuredSpawnOffLoop(begun.receipt.launchId, reason, { announce: false });
      return refuse(reason);
    }
    if (begun.kind === "created") launchId = begun.receipt.launchId;
    if (begun.kind === "created" && begun.receipt.conversationId) {
      /* The structured host delivers the first prompt under this receipt's
         stable id. Preserve the admitted member for transcript ingest and
         member-filtered remote pulls, including a later delivery retry. */
      recordMessageAuthor({ actor: spawnActor, clientMessageId: `spawn_${begun.receipt.launchId}`,
        conversationId: begun.receipt.conversationId, text: prompt });
      recordTeamEvent({
        actor: spawnActor,
        action: "agent.started",
        project: spawnProject,
        subject: { kind: "conversation", id: begun.receipt.conversationId, title: launchTitle },
        detail: { role: role.value?.role ?? null, engine },
      });
    }
    /* ATTRIBUTION, not a gate (#1279's rule, launch seam). The binding no
       longer refuses a launch that NAMES an account outside the project's pool,
       so the crossing has to be visible instead — the project view renders this
       journal beside the pool, and an account carrying work it is not bound to
       must read as a decision somebody made rather than as a fence that quietly
       stopped holding. Recorded once the receipt exists, because that is the
       point past which this account is what the work runs on, and only for the
       account the request actually named: a degraded pin landed on a different
       account and nobody chose that one. Within the pool it records nothing.

       `created` ONLY. A replay of the same `clientAttemptId` — a lost response
       retried, an existing attempt resumed — is the same launch arriving twice,
       not a second choice, and the journal is capped: duplicates evict the
       older crossings it exists to keep. */
    /* Project account bindings cover Claude and Codex; a Copilot launch names
       its account or uses the selected one, so there is no pool to cross. */
    const accountOverride = begun.kind === "created" && engine !== "copilot" && engine !== "antigravity" && requestedAccountId && account.accountId === requestedAccountId
      ? attributeNamedAccountChoice({
        engine,
        project: spawnProject,
        accountId: requestedAccountId,
        conversationId: begun.receipt.conversationId ?? null,
        actor: authenticatedCaller?.kind === "agent"
          ? { kind: "agent", conversationId: authenticatedCaller.conversationId }
          : { kind: "operator" },
        via: "launch",
      }) ?? undefined
      : undefined;
    /* THE NOTICE RIDES THE ANSWER, as it does at the two switch seams
       (`delivery.ts`, `structuredControls.ts`). It is the contract
       `attributeNamedAccountChoice` states: a journal that would not take the
       record answers `recorded: false` with the reason, and the caller's answer
       carries it to whoever made the choice. That matters more here than there
       — this journal is now the ONLY thing that makes an out-of-pool launch
       visible, so a state directory that cannot be written to would otherwise
       let the crossing happen behind a perfectly ordinary spawn response. */
    /* A role launch states which model runs (docs/design/model-sizing-tiers.md §3). */
    const runtime = role.value || tierResolution.tier ? launchRuntimeLabel({
      roleId: role.value?.role ?? null,
      variant: variantForParams(role.value?.role, role.value?.params),
      engine,
      model: selectedModel.model,
      effort: reasoning.effort ?? null,
      explicit: role.value?.explicitRuntime ?? false,
      serviceTier: launchTier,
      preferredServiceTier: tierResolution.source === "role-default" ? tierResolution.tier : null,
    }) : null;
    const withAccountOverride = (body: SpawnResponse): SpawnResponse =>
      ({ ...body, ...(accountOverride ? { accountOverride } : {}), ...(runtime ? { runtime } : {}) });
    let queuedReceipt = begun.receipt;
    // A later quota observation cannot replace an already admitted payload or
    // restart its deployment budget when the caller replays the same request.
    if (queuedUntil && queuedTitle && requestedAccountId && !begun.receipt.queuedPinnedSpawn?.admissionDeadlineAt) {
      const existingQueue = begun.receipt.queuedPinnedSpawn;
      let queuedImageRefs: StructuredImageRef[];
      if (existingQueue) {
        queuedImageRefs = existingQueue.imageRefs;
      } else {
        try { queuedImageRefs = await dependencies.storeImages(images); }
        catch (error) { throw new RuntimeImageStorageError(error instanceof Error ? error.message : String(error)); }
      }
      queuedReceipt = (await registry.deliveryWriteOrBusy({ label: "registry.queuePinnedSpawn" }, registry.queuePinnedSpawn.bind(registry, begun.receipt.launchId, {
        version: 1,
        retryAt: queuedUntil,
        accountId: requestedAccountId,
        locale: prefersUkrainian(req) ? "uk" : "en",
        spec,
        ["prompt"]: prompt,
        imageRefs: queuedImageRefs,
        parentArtifactPath,
        pipelineSourceConversationId,
      }, queuedTitle)));
      signalOperatorLaunch(queuedReceipt);
    }
    const adoptMaterializedAttempt = async (receipt: typeof begun.receipt, agentPath: string): Promise<void> => {
      if (!pipelineSourceConversationId || !dependencies.adoptPipelineAttemptFromSource) return;
      const materialized = registry.readOnlySnapshot().receipts[receipt.launchId] ?? receipt;
      /* Copilot is not a pipeline stage engine yet (design slice 4). */
      if (materialized.engine === "copilot") return;
      try {
        await dependencies.adoptPipelineAttemptFromSource(pipelineSourceConversationId, {
          launchId: materialized.launchId,
          conversationId: materialized.conversationId,
          sessionId: materialized.key?.sessionId ?? null,
          agentPath,
          paneId: materialized.verifiedHost?.paneId ?? materialized.pane?.paneId ?? null,
          startedAt: materialized.createdAt,
          runtime: {
            engine: materialized.engine,
            model: materialized.launchProfile.model,
            effort: materialized.launchProfile.effort,
            ...(materialized.engine === "codex" && materialized.launchProfile.serviceTier
              ? { serviceTier: materialized.launchProfile.serviceTier } : {}),
          },
        });
      } catch (error) {
        spawnDiagnosticError("[spawn] pipeline attempt adoption failed", {
          launchId: materialized.launchId,
          conversationId: materialized.conversationId,
          sourceConversationId: pipelineSourceConversationId,
          error,
        });
      }
    };
    const deferStructuredSpawn = (
      receipt: typeof begun.receipt,
      runtimeClient: NonNullable<ReturnType<typeof dependencies.runtimeHostClient>>,
      imageRefs: StructuredImageRef[],
    ): void => {
      dependencies.defer(async () => {
        let response: SpawnResponse;
        let launchAccount = account;
        const failOwnedAdmission = (reason: string) => registry.failStructuredSpawnOffLoop(receipt.launchId, reason, {
          recoveryFence: (_file, current) => current.state === "starting" && !current.key && !current.pane
            && Boolean(receipt.admissionOwner && current.admissionOwner
              && sameRecordedProcessIdentity(receipt.admissionOwner, current.admissionOwner)),
        });
        const releaseCleanerAdmission = async () => {
          if (!diskCleaner || !dependencies.autonomousAdmissionHeld?.()) return false;
          while (true) {
            const current = registry.spawnReceipt(receipt.launchId);
            if (current?.state !== "starting" || !current.admissionOwner || !receipt.admissionOwner
              || !sameRecordedProcessIdentity(receipt.admissionOwner, current.admissionOwner)) return true;
            const released = await registry.deliveryWrite({ label: "spawn.cleaner-drain-hold" }, () =>
              registry.releaseSpawnActuation(receipt.launchId, receipt.admissionOwner!));
            if (released.acquired) return true;
            await new Promise(resolve => setTimeout(resolve, 25));
          }
        };
        try { authorizeLaunch(receipt); }
        catch {
          if (await releaseCleanerAdmission()) return;
          await failOwnedAdmission("autonomous launch authorization revoked");
          return;
        }
        try {
          const launchAccountId = receipt.queuedPinnedSpawn?.launchAccountId ?? receipt.queuedPinnedSpawn?.accountId;
          if (launchAccountId && launchAccountId !== account.accountId) {
            launchAccount = dependencies.resolveSpawnAccount(engine, launchAccountId);
            if (launchAccount.engine !== engine || launchAccount.accountId !== launchAccountId) {
              throw new Error("queued direct spawn resolved a different account");
            }
          }
          // Replays keep the durable launch id and first-message identity. A
          // handover gets the admission window before the card is failed.
          response = await withRuntimeAdmissionRetry(async () => {
            const current = registry.spawnRecoverySnapshot([receipt.launchId]).receipts[receipt.launchId];
            if (!current || current.state !== "starting") {
              throw new Error(current?.error ?? "structured launch admission already settled");
            }
            if (receipt.admissionOwner && (!current.admissionOwner
              || !sameRecordedProcessIdentity(receipt.admissionOwner, current.admissionOwner))) {
              throw new Error("structured launch admission ownership changed");
            }
            try { authorizeLaunch(receipt); }
            catch {
              if (await releaseCleanerAdmission()) throw new CleanerDrainHold("cleaner launch held by update drain");
              await failOwnedAdmission("autonomous launch authorization revoked");
              throw new Error("autonomous launch authorization revoked");
            }
            try {
              return await dependencies.spawnStructuredConversation({
                engine,
                receipt,
                spec: receipt.queuedPinnedSpawn?.spec ?? spec,
                account: launchAccount,
                ["prompt"]: receipt.queuedPinnedSpawn?.prompt ?? prompt,
                imageRefs,
                registry,
                client: runtimeClient,
                authorize: () => {
                  try { authorizeLaunch(receipt); }
                  catch (error) {
                    if (diskCleaner && dependencies.autonomousAdmissionHeld?.()) {
                      throw new CleanerDrainHold("cleaner launch held by update drain", { cause: error });
                    }
                    throw error;
                  }
                },
              });
            } catch (error) {
              // The launcher may already have settled its own failure. That
              // durable result ends retries even if its last error was transport.
              const current = registry.spawnRecoverySnapshot([receipt.launchId]).receipts[receipt.launchId];
              if (current && ["failed", "conflicted", "completed"].includes(current.state)) {
                throw new Error(error instanceof Error ? error.message : String(error), { cause: error });
              }
              throw error;
            }
          }, dependencies.runtimeAdmissionRetry);
          await recordActualSpawnAccountOffLoop(registry, receipt, launchAccount.accountId, response.path);
        } catch (error) {
          if (error instanceof CleanerDrainHold) {
            await releaseCleanerAdmission();
            return;
          }
          spawnDiagnosticError("[spawn] structured launch failed", {
            launchId: receipt.launchId,
            conversationId: receipt.conversationId,
            error,
          });
          /* Older adapters can throw before recording a durable result. Hand
             unbound transport failures back to the queue while its original
             budget remains; terminal settlement still requires this owner. */
          if (error instanceof Error) {
            const current = registry.spawnRecoverySnapshot([receipt.launchId]).receipts[receipt.launchId];
            if (current?.state !== "starting" || !current.admissionOwner || !receipt.admissionOwner
              || !sameRecordedProcessIdentity(receipt.admissionOwner, current.admissionOwner)) return;
            if (isRuntimeHostTransportFailure(error) && await registry.deliveryWriteOrBusy({ label: "spawn.route-defer-admission" }, () =>
              registry.deferStructuredSpawnAdmission(receipt.launchId, receipt.admissionOwner!, dependencies.runtimeAdmissionRetry?.now?.() ?? Date.now(), error.message))) {
              return;
            }
            await failOwnedAdmission(hardenedRedact(`structured spawn failed: ${error.message}`).replace(/\s+/g, " ").trim().slice(0, 500));
          }
          return;
        }
        if (parentArtifactPath && response.path) {
          try {
            rememberHandoffChild(response.path, parentArtifactPath);
            persistHandoffLineage();
          } catch (error) {
            spawnDiagnosticError("[spawn] handoff lineage persistence failed", {
              launchId: receipt.launchId,
              conversationId: receipt.conversationId,
              childArtifactPath: response.path,
              parentArtifactPath,
              error,
            });
          }
        }
        if (response.path) await adoptMaterializedAttempt(receipt, response.path);
        if (response.path && fs.existsSync(response.path)) {
          try {
            await dependencies.publishFilesRevision?.(runtimeClient);
          } catch (error) {
            spawnDiagnosticError("[spawn] transcript materialization refresh failed", {
              launchId: receipt.launchId,
              conversationId: receipt.conversationId,
              artifactPath: response.path,
              error,
            });
          }
        }
      });
    };
    const persistStructuredPayload = async (receipt: SpawnReceipt): Promise<SpawnReceipt> => {
      if (receipt.queuedPinnedSpawn) return receipt;
      let imageRefs: StructuredImageRef[];
      try { imageRefs = await dependencies.storeImages(images); }
      catch (error) { throw new RuntimeImageStorageError(error instanceof Error ? error.message : String(error)); }
      const now = dependencies.runtimeAdmissionRetry?.now?.() ?? Date.now();
      const queued = await registry.deliveryWriteOrBusy({ label: "registry.queueStructuredAdmission", operationId: receipt.launchId }, () => {
        const current = registry.spawnReceipt(receipt.launchId);
        if (current?.queuedPinnedSpawn) return current;
        return registry.queuePinnedSpawn(receipt.launchId, {
          version: 1, retryAt: new Date(now).toISOString(),
          admissionDeadlineAt: new Date(now + (dependencies.runtimeAdmissionRetry?.deadlineMs ?? DEPLOY_ADMISSION_BUDGET_MS)).toISOString(),
          accountId: receipt.accountId ?? account.accountId,
          ...(receipt.accountId !== account.accountId ? { launchAccountId: account.accountId } : {}),
          locale: prefersUkrainian(req) ? "uk" : "en", spec, prompt, imageRefs,
          parentArtifactPath, pipelineSourceConversationId,
        }, receipt.launchProfile.title ?? launchTitle);
      });
      signalOperatorLaunch(queued);
      return queued;
    };
    if (begun.kind === "replay") {
      const structured = identityMaterializationFence(registry.readOnlySnapshot()).isStructured(queuedReceipt);
      let receipt = queuedReceipt;
      let initialMessage: SpawnResponse["initialMessage"] | undefined;
      const runtimeClient = structured ? dependencies.runtimeHostClient() : null;
      if (runtimeClient && !queuedUntil) {
        // Queued admission retains its deployment deadline. Host-setup
        // reconciliation starts after runtime acknowledgement retires it.
        if (!receipt.queuedPinnedSpawn?.admissionDeadlineAt) {
          try {
            const reconciled = await reconcileStructuredSpawnReplay(receipt.launchId, registry, runtimeClient);
            receipt = reconciled;
            initialMessage = reconciled.initialMessage;
          } catch {
            /* The durable registry receipt remains available during runtime resynchronization. */
          }
        }
        /* A reservation nothing ever dispatched starts its launch from here, so
           it passes the same trusted admission a fresh one did: an account or
           replacement guard that refused after membership committed must not
           be skipped by the same-key replay that claims the custody it
           released. The guard and the claim share the account lock. */
        const current = registry.spawnReceipt(receipt.launchId) ?? receipt;
        const fromScratch = (candidate: SpawnReceipt) => registry.spawnReceiptDispatchStranded(candidate);
        const commitReplayAdmission = fromScratch(current)
          ? await dependencies.prepareAccountAdmission?.(account.accountId) : undefined;
        const revalidate = () => {
          const latest = registry.spawnReceipt(receipt.launchId);
          if (!latest || !fromScratch(latest)) return;
          if (!fromScratch(current)) throw new AccountAdmissionChangedError();
          dependencies.assertLaunchReservation?.();
          if (ranking && (engine === "claude" || engine === "codex")) {
            const selection = selectProjectAccount({ project: spawnProject, engine, model: selectedModel.model,
              accounts: [{ id: account.accountId, authPresent: true }], observations: registry.quotaObservations(engine),
              bindings: accountProjectBindings(), requestedId: account.accountId, incumbentId: incumbentId(), requireCapacity: true, ranking });
            if (selection.kind !== "available") throw new ProjectAccountRefusedError(selection, engine, spawnProject);
          }
          dependencies.assertAccountAdmission?.(account.accountId);
          commitReplayAdmission?.();
        };
        const claimed = await registry.accountMutationWrite("spawn replay dispatch admission",
          () => registry.claimStartingStructuredSpawn(receipt.launchId), revalidate);
        if (!claimed.acquired) throw new AccountMutationBusyError();
        const admission = claimed.value;
        receipt = admission.receipt;
        if (admission.claimed) {
          try { receipt = await persistStructuredPayload(receipt); }
          catch (error) {
            /* No deferred work exists after this rejection. A compare-and-set
               release lets the next retry claim the lease immediately. */
            if (admission.receipt.admissionOwner) {
              (await registry.deliveryWriteOrBusy({ label: "registry.releaseStartingStructuredSpawn" }, registry.releaseStartingStructuredSpawn.bind(registry, receipt.launchId, admission.receipt.admissionOwner)));
            }
            throw new RuntimeImageStorageError(error instanceof Error ? error.message : String(error));
          }
          deferStructuredSpawn({ ...receipt, admissionOwner: admission.receipt.admissionOwner }, runtimeClient, receipt.queuedPinnedSpawn!.imageRefs);
        }
      }
      // A concurrent request can observe the live publisher before its payload
      // commits. Leave that owner working; acceptance needs durable input.
      if (structured && receipt.state === "starting" && !receipt.key && !receipt.pane
        && !receipt.queuedPinnedSpawn && !receipt.hostSetupStartedAt) {
        return NextResponse.json({
          error: "The launch is still being prepared. Retry the same request.",
          code: "spawn_preparing", retryable: true,
          launchId: receipt.launchId, conversationId: receipt.conversationId,
        }, { status: 503 });
      }
      if (receipt.artifactPath
        && identityMaterializationFence(registry.readOnlySnapshot()).allowsReceipt(receipt, { structured })) {
        await adoptMaterializedAttempt(receipt, receipt.artifactPath);
      }
      /* A prior request may have durably installed a queued pinned launch
         before its response was lost. Once replay has observed that durable
         queue, hand its foreground lease back so the due-queue reaper can own
         the launch independently of this still-live Viewer process. */
      if (queuedUntil && queuedReceipt.admissionOwner) {
        queuedReceipt = (await registry.deliveryWriteOrBusy({ label: "registry.releaseSpawnActuation" }, registry.releaseSpawnActuation.bind(registry, queuedReceipt.launchId, queuedReceipt.admissionOwner))).receipt;
        receipt = queuedReceipt;
      }
      const response = withAccountOverride(spawnResponseForReceipt(receipt, receipt.artifactPath, {
        structured,
        initialMessage: queuedUntil ? "queued" : initialMessage,
      }));
      return NextResponse.json(response, { status: spawnReplayStatus(response, structured) });
    }
    if (queuedUntil) {
      const releasedQueuedReceipt = queuedReceipt.admissionOwner
        ? (await registry.deliveryWriteOrBusy({ label: "registry.releaseSpawnActuation" }, registry.releaseSpawnActuation.bind(registry, queuedReceipt.launchId, queuedReceipt.admissionOwner))).receipt
        : queuedReceipt;
      return NextResponse.json(
        withAccountOverride(spawnResponseForReceipt(releasedQueuedReceipt, releasedQueuedReceipt.artifactPath, {
          structured: true,
          initialMessage: "queued",
        })),
        { status: 202 },
      );
    }
    const runtimeClient = dependencies.runtimeHostClient();
    if (!runtimeClient) throw new Error("structured spawn runtime host is unavailable");
    const receipt = await persistStructuredPayload(begun.receipt);
    deferStructuredSpawn({ ...receipt, admissionOwner: begun.receipt.admissionOwner }, runtimeClient, receipt.queuedPinnedSpawn!.imageRefs);
    return NextResponse.json(
      withAccountOverride(spawnResponseForReceipt(begun.receipt, begun.receipt.artifactPath, {
        structured: true,
      })),
      { status: 202 },
    );
  } catch (error) {
    if (error instanceof AutonomousSpawnAdmissionHeldError) {
      return NextResponse.json({ code: "AUTO_UPDATE_DRAIN", ...updateHoldWait() }, { status: 503 });
    }
    const receipt = launchId ? registry.readOnlySnapshot().receipts[launchId] : null;
    /* A queued pinned launch has reserved its durable identity, while no
       process or host has been admitted. Preserve that receipt across a
       transient SQLite failure so the caller can replay the same attempt key.
       Failing it here would make the replay conflict with its own reservation. */
    if (isSqliteBusy(error) && queuedPinnedAttempt && receipt?.accountPin && receipt.accountId
      && receipt.state === "starting" && receipt.pane === null && receipt.key === null) {
      return NextResponse.json({
        error: error instanceof Error ? error.message : String(error),
        code: "SQLITE_BUSY",
        retryable: true,
      }, { status: 500 });
    }
    if (receipt && receipt.pane === null) await registry.failSpawnOffLoop(receipt.launchId, "spawn failed before pane binding");
    if (error instanceof SpawnParentError) return NextResponse.json({ error: error.message }, { status: error.status });
    if (error instanceof TeamError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    if (error instanceof LaunchMembershipError) return NextResponse.json({ error: error.message, ...(error.code ? { code: error.code } : {}) }, { status: error.status });
    if (error instanceof SpawnAdmissionFenceConflictError) return NextResponse.json({ error: error.message }, { status: 409 });
    if (error instanceof SpawnAdmissionFenceError) return NextResponse.json({ error: error.fence.error, code: "spawn_admission_refused" }, { status: error.fence.status });
    if (error instanceof CuratorSpawnAdmissionError) return NextResponse.json({ error: error.message, code: "curator_admission_refused" }, { status: 409 });
    if (error instanceof AccountProjectBindingsUnreadableError) return NextResponse.json({ error: error.message }, { status: 409 });
    if (error instanceof ProjectAccountRefusedError || error instanceof MemberAccountRefusedError) {
      const refusedProject = explicitProject ?? projectForCwd(cwd);
      return projectAccountRefusedResponse(error, refusedProject, !!workspacePrincipal && engine !== "copilot" && engine !== "antigravity" && accountsHiddenFromMember(refusedProject, engine));
    }
    /* Typed terminal admission rejection (#393): the durable receipt already
       exists and no transcript or process was created. */
    if (error instanceof SpawnAdmissionError) return NextResponse.json(spawnRejectionResponse(error), { status: 403 });
    if (error instanceof SpawnChildLimitError) return NextResponse.json({ error: error.message }, { status: 429 });
    if (error instanceof RuntimeImageStorageError) return NextResponse.json({ error: error.message }, { status: 503 });
    if (error instanceof UnknownAccountError || error instanceof UnknownClaudeAccountError) return NextResponse.json({ error: error.message }, { status: 400 });
    /* An MCP dispatch refused for a changed or busy account before it reserved
       anything leaves no receipt, and the MCP service never re-dispatches its
       key, so without a fence recovery reads "execution remains possible" for
       ever. The fence shares the reservation's lock and receipt check: a launch
       that already holds the key keeps it, and a later reservation under the
       key is refused. Other callers replay the same key, so they get none. */
    if (isAccountAdmissionRetryable(error) && mcpDispatchId && clientAttemptId && !existingAttempt && !launchId) {
      await fenceSpawnAdmissionRejection(body as Record<string, unknown>, 409,
        `${error.message} No launch was reserved under this attempt, so a new request is safe.`, dependencies);
    }
    const accountError = spawnAccountErrorResponse(error);
    if (accountError) return accountError;
    if (receipt?.pane) {
      if (receipt.state === "prompt-delivered" || receipt.state === "host-verified") (await registry.deliveryWriteOrBusy({ label: "registry.markSpawnPathPending" }, registry.markSpawnPathPending.bind(registry, receipt.launchId)));
      const recovered = registry.readOnlySnapshot().receipts[receipt.launchId];
      if (recovered) return NextResponse.json(spawnResponseForReceipt(recovered, recovered.artifactPath));
    }
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}
