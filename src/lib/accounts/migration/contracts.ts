import { parseStartContext, type StartContext } from "@/lib/agent/startContext";
import { isLegatusProject } from "@/lib/projects/serviceProject";
/** Maximum automatic claims of one admitted message across recovery and migration. */
export const DELIVERY_ATTEMPT_LIMIT = 12;

import { sameRecordedProcessIdentity } from "@/lib/processIdentity";
import { assertAgentMemoryMax } from "@/lib/runtime/agentMemoryConfig";
import type { AgentEngine } from "@/lib/agent/cli";
import type { RuntimeDeliveryFailure } from "@/lib/runtime/contracts";
import type { QuotaEngine } from "./quotaPolicy";
import { grantedMcpServers, type McpGrantPolicy } from "@/lib/agent/mcpAllowlist";
import { grantedPlugins } from "@/lib/agent/pluginAllowlist";
import type { MessageOrigin } from "@/lib/runtime/messageOrigin";
import type { StructuredImageRef } from "@/lib/runtime/structuredContent";
import { derivedSpawnTitle, durableSemanticTitle } from "@/lib/title";
import type { AgentGoal, AgentPlan, EngineLimits, LimitsProvenance, QuotaWindowKey } from "@/lib/types";

export type MigrationEngine = Extract<AgentEngine, "claude" | "codex">;
export type ViewerConversationId = `conversation_${string}`;
export type MigrationOrigin = "manual" | "auto";
export type MigrationPhase = "requested" | "waiting-turn" | "preparing" | "successor-starting" | "verifying" | "committed" | "failed-recoverable" | "rolled-back";
export type MigrationIntentState = "draining" | "complete" | "stopped";

/**
 * Durable conversation-level project authority (issue #315). Distinct from
 * `launchProfile.project`, which stays a workflow/legacy hint: ownership is
 * written only by an explicit operator spawn or a relocation operation, and
 * every files/catalog/board projection must rank it above cwd derivation.
 */
export interface ConversationProjectOwnership {
  project: string;
  source: "operator" | "relocation";
  setAt: string;
  operationId: string;
}

/* Project keys are scanner slugs (`projectFromSlug` output): dash-joined
   alphanumerics, optionally rooted with a leading dash, plus the dots that a
   home-directory basename can contribute. Anything outside that shape (path
   separators, whitespace, empty) is an ambiguous alias and must be rejected
   before it becomes durable ownership. */
const PROJECT_KEY_PATTERN = /^-?[A-Za-z0-9][A-Za-z0-9._-]{0,126}$/;

export function validExplicitProject(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const project = value.trim();
  return PROJECT_KEY_PATTERN.test(project) || (isLegatusProject(project) && PROJECT_KEY_PATTERN.test(project.slice("legatus:".length))) ? project : null;
}

export function normalizeProjectOwnership(value: unknown): ConversationProjectOwnership | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const ownership = value as Record<string, unknown>;
  const project = validExplicitProject(ownership.project);
  if (!project) return null;
  if (ownership.source !== "operator" && ownership.source !== "relocation") return null;
  return {
    project,
    source: ownership.source,
    setAt: typeof ownership.setAt === "string" ? ownership.setAt : "1970-01-01T00:00:00.000Z",
    operationId: typeof ownership.operationId === "string" ? ownership.operationId : "",
  };
}

export interface LaunchProfile {
  /** Bounded proof of the Claude account selector's inputs at a pipeline launch. */
  accountSelection?: AccountSelectionSnapshot;
  /** Server-attributed team launch; copied on resume, migration and delegation. */
  /** `fromMessage` marks a seat launch whose fence came from a member's message
      and no designation: the next person who writes to the conversation decides
      its reach. Absent, the binding is durable. */
  workspace?: { memberId: string; workspaceId: string | null; fromMessage?: true };
  /** Stage request; null/absent inherits project and role settings at launch. */
  agentMemoryMaxBytes?: number | null;
  /** Text-free role variant selector for resource planning after restart. */
  agentMemoryRoleParams?: Record<string, string | number>;
  cwd: string;
  model: string | null;
  effort: string | null;
  fast: boolean | null;
  serviceTier?: string | null;
  permissionMode: string | null;
  /** Legacy launches use this as their engine restriction. Pipeline launches
      with an explicit sandbox use it as durable repository-policy metadata. */
  readOnly: boolean | null;
  /** Explicit tool/network boundary. "read-only" is a read-only role held by
      its engine (src/lib/agent/readOnlyRole.ts). Null/absent preserves legacy
      readOnly interpretation for durable generations created before the axis
      split. */
  sandbox?: "full" | "restricted" | "read-only" | null;
  /** A verified owner relay may use only its request-bound seat handoff. */
  ownerRelayHandoffOnly?: boolean;
  allowSubagents: boolean;
  /** No automatic memory reaches this conversation: no learned rules, no
      shared-memory hook, and its engine's own memory off. Set at spawn for a
      clean role or review gate (src/lib/memory/eligibility.ts) and kept on
      every resume. Absent means memory is allowed. */
  cleanMemory?: boolean;
  /** Explicit window choices. cleanMemory disables automatic sources independently of the selected costume. */
  startContext?: StartContext;
  /** Delegated Codex launches omit the machine skills catalogue on every resume. */
  omitSkillsInstructions?: boolean;
  /** Text-free selector, replayed from SQLite at every engine process start.
      reader "operator" marks the operator's own root conversation in Delegatus
      mode: it reads the project and machine rules under its own notice. */
  learnedRules?: { project: string; roleId: string | null; reader?: "operator" };
  mcpServers: string[];
  /** Codex plugins granted to this session (issue #687). Decided once, at
      spawn, from the session's origin; a resume replays it and can never
      widen it. Empty for every delegated session. */
  plugins: string[];
  title: string | null;
  project: string | null;
  parentConversationId: ViewerConversationId | null;
  role: "root" | "worker";
  goal: AgentGoal | null;
  plan: AgentPlan | null;
}

type DurableLaunchAccess = Partial<Pick<LaunchProfile, "readOnly" | "sandbox" | "ownerRelayHandoffOnly">> | null | undefined;

export function explicitLaunchProfileSandbox(profile: DurableLaunchAccess): NonNullable<LaunchProfile["sandbox"]> | null {
  return profile?.sandbox === "full" || profile?.sandbox === "restricted" || profile?.sandbox === "read-only"
    ? profile.sandbox
    : null;
}

export function launchProfileEngineReadOnly(profile: DurableLaunchAccess): boolean {
  const sandbox = explicitLaunchProfileSandbox(profile);
  return profile?.ownerRelayHandoffOnly === true || sandbox === "read-only" || sandbox === null && profile?.readOnly === true;
}

export function launchProfileCodexSandbox(profile: DurableLaunchAccess): string | null {
  if (profile?.ownerRelayHandoffOnly === true) return "read-only";
  const sandbox = explicitLaunchProfileSandbox(profile);
  if (sandbox === "full") return "danger-full-access";
  if (sandbox === "restricted") return "workspace-write";
  if (sandbox === "read-only") return "read-only";
  return profile?.readOnly === true ? "read-only" : null;
}

export function emptyLaunchProfile(
  overrides: Partial<LaunchProfile> = {},
  /* The grant bound to enforce. Production omits it; the storage layer threads
     a test policy through so the origin rules can be exercised against a bound
     that HAS a grantable connector (issue #739). */
  policy?: McpGrantPolicy,
): LaunchProfile {
  assertAgentMemoryMax(overrides.agentMemoryMaxBytes);
  const startContext = overrides.startContext === undefined ? undefined : parseStartContext(overrides.startContext);
  return {
    cwd: "",
    model: null,
    effort: null,
    fast: null,
    permissionMode: null,
    readOnly: null,
    sandbox: null,
    allowSubagents: false,
    title: null,
    project: null,
    parentConversationId: null,
    role: "worker",
    goal: null,
    plan: null,
    ...overrides,
    ...(startContext ? { startContext } : {}),
    ...(startContext?.clean ? { cleanMemory: true, omitSkillsInstructions: true } : {}),
    accountSelection: normalizedAccountSelection(overrides.accountSelection),
    // Workspace-bound launches keep only Viewer, including queued and
    // successor profiles copied outside registry admission.
    mcpServers: grantedMcpServers(overrides.workspace ? null : overrides.mcpServers, policy),
    /* The grant bound is enforced again here: a durable profile can only ever
       carry plugins the Viewer is allowed to grant (issue #687). */
    plugins: grantedPlugins(overrides.plugins),
  };
}

/** Freeze the one semantic profile shared by provider actuation, host
    publication, and the committed successor generation. */
export function migrationSuccessorLaunchProfile(profile: LaunchProfile): LaunchProfile {
  return emptyLaunchProfile({
    ...profile,
    title: durableSemanticTitle(profile.title, 120) ?? derivedSpawnTitle(
      "migration successor",
      profile.goal?.objective ?? profile.cwd,
      "Conversation migration",
    ),
  });
}

export interface GenerationHostEvidence {
  /** `claude-fork`: a successor transcript the viewer wrote itself (issue #889);
      no process existed at creation, the broker host is published from it. */
  kind: "tmux" | "codex-app-server" | "claude-stream" | "claude-fork";
  identity: string;
  epoch: number;
  verifiedAt: string;
  tmuxHost?: {
    kind: "tmux";
    endpoint: string;
    server: { pid: number; startIdentity: string | null };
    paneId: string;
    panePid: { pid: number; startIdentity: string | null };
    windowName: string;
    agent: { pid: number; startIdentity: string | null };
    argv: string[];
  };
}

export interface NativeGeneration {
  id: string;
  path: string;
  accountId: string | null;
  launchProfile: LaunchProfile;
  historyHash: string | null;
  host: GenerationHostEvidence | null;
  /** Original Codex transcript/account binding, frozen when verified host
      custody is committed. Inventory reconciliation may rewrite path/accountId;
      an unverified account rebind quarantines the whole interval. endedAt is
      the discovery time, never a proven account-switch boundary. */
  quotaCustody?: { accountId: string; artifactPath: string; endedAt?: string };
  createdAt: string;
  archivedAt: string | null;
}

export interface ConversationMigration {
  /** Exact successor grant whose creation refused or whose cleanup completed. */
  retiredWorkerGrant?: string;
  intentId: string;
  /** Who requested this move. The engine intent can outlive a manual switch
      and be reused for a different conversation on the same route. */
  enrollmentOrigin?: MigrationOrigin;
  /** The delivery drain released this unstarted move onto its source generation. */
  releasedToSource?: true;
  /** Automatic paid-credit recovery keeps its project/capacity fence on replay. */
  creditGuard?: true;
  /** This conversation's migration start, preserved through phase transitions.
      Older records fall back to the intent's creation time. */
  startedAt?: string;
  phase: MigrationPhase;
  targetId: string;
  revision: number;
  error: string | null;
  errorCode: string | null;
  operationId: string;
  sourceGenerationId: string;
  /** Semantic successor identity frozen before provider actuation. */
  successorLaunchProfile?: LaunchProfile | null;
  providerReceipt: ProviderReceipt | null;
  /** Continuity artifacts created by the active succession and awaiting commit. */
  pendingContinuityPaths: string[];
  /** Canonical board project whose path aliases have converged for this generation. */
  boardProject: string | null;
  /** Migration operation whose aliases have converged in boardProject. */
  boardOperationId: string | null;
  /** Project currently holding this conversation's durable placement. */
  boardPlacementProject: string | null;
  updatedAt: string;
}

export interface ProviderReceipt {
  operationId: string;
  nativeId: string;
  path: string;
  /** Provider-created artifacts that retain the conversation identity throughout migration. */
  continuityPaths: string[];
  historyHash: string;
  host: GenerationHostEvidence;
}

export function sameGenerationHostEvidence(left: GenerationHostEvidence, right: GenerationHostEvidence): boolean {
  if (left.kind !== right.kind || left.identity !== right.identity || left.epoch !== right.epoch) return false;
  const leftTmux = left.tmuxHost;
  const rightTmux = right.tmuxHost;
  if (!leftTmux || !rightTmux) return leftTmux === rightTmux;
  return leftTmux.kind === rightTmux.kind
    && leftTmux.endpoint === rightTmux.endpoint
    && sameRecordedProcessIdentity(leftTmux.server, { pid: rightTmux.server.pid, startIdentity: rightTmux.server.startIdentity })
    && leftTmux.paneId === rightTmux.paneId
    && sameRecordedProcessIdentity(leftTmux.panePid, { pid: rightTmux.panePid.pid, startIdentity: rightTmux.panePid.startIdentity })
    && leftTmux.windowName === rightTmux.windowName
    && sameRecordedProcessIdentity(leftTmux.agent, { pid: rightTmux.agent.pid, startIdentity: rightTmux.agent.startIdentity })
    && leftTmux.argv.length === rightTmux.argv.length
    && leftTmux.argv.every((argument, index) => argument === rightTmux.argv[index]);
}

export function sameProviderReceiptOutcome(left: ProviderReceipt, right: ProviderReceipt): boolean {
  return left.operationId === right.operationId
    && left.nativeId === right.nativeId
    && left.path === right.path
    && left.historyHash === right.historyHash
    && left.continuityPaths.length === right.continuityPaths.length
    && left.continuityPaths.every((pathname, index) => pathname === right.continuityPaths[index])
    && sameGenerationHostEvidence(left.host, right.host);
}

export interface MigrationEvidence {
  sourceId: string;
  sourcePercent: number;
  sourceWindow: QuotaWindowKey;
  targetId: string;
  targetPercent: number;
  targetWindow: QuotaWindowKey;
  observedAt: string;
}

export interface MigrationIntent {
  id: string;
  engine: MigrationEngine;
  targetId: string;
  origin: MigrationOrigin;
  /** An engine drain moves every conversation and owns routing, the Accounts
      panel banner, and the auto-balance outcome/cooldown. A conversation
      intent (issue #97 reseat) moves exactly one thread and must stay
      invisible to all engine-wide machinery. Absent on pre-#97 data: engine. */
  scope?: "engine" | "conversation";
  revision: number;
  state: MigrationIntentState;
  createdAt: string;
  updatedAt: string;
  requestIds: string[];
  evidence: MigrationEvidence | null;
  stoppedAt: string | null;
  /** Present from the transaction that stopped the intent until the last
      transaction of its sweep. The stop itself settles the conversations the
      intent owns; the engine's other conversations are opted out of the
      stopped target afterwards, a bounded number per transaction, so the
      registry's write lock is never held for the whole engine. `stampedAt` is
      the stop's own time, which every row the sweep writes carries. `optOut`
      is the stop's decision: whether the engine was routed to this intent's
      target when it stopped. While it is present, every conversation whose
      migration the intent still owns is rolled back as far as any reader or
      writer is concerned, whether or not the sweep has reached it. */
  stopSweep?: MigrationStopSweep | null;
}

export interface MigrationStopSweep {
  stampedAt: string;
  optOut: boolean;
  /** The stop's place among the opt-out decisions of its engine: a number the
      registry hands out in the transaction that decides, each larger than the
      one before, so two decisions of one millisecond are still ordered. A
      conversation that starts or changes account while the stop's sweep is
      still writing is placed against the same number, so what the stop
      covered is never read from the clock. */
  order?: number;
  /** What the stop tells the senders of the input it cancels. */
  reason?: string;
}

export interface AutoBalancePolicy {
  enabled: boolean;
  revision: number;
  cooldownUntil: string | null;
  departed: Record<string, string>;
  lastOutcome: {
    at: string;
    kind: "switched" | "failed" | "skipped";
    fromId: string | null;
    fromPercent: number | null;
    toId: string | null;
    toPercent: number | null;
    window: QuotaWindowKey | null;
    detail: string | null;
  } | null;
  lastTrigger: MigrationEvidence | null;
  lastCheckAt: string | null;
  sustain: { signature: string; firstAt: string; lastAt: string; bootId: string } | null;
  restartedAt: string;
}

export interface TurnState {
  state: "busy" | "terminal" | "idle" | "unknown";
  source: "lifecycle" | "tool" | "assistant" | "empty";
  terminalAt: string | null;
}

export interface DurableQuotaObservation {
  /** Failed automatic probe, Unix ms. Never advances either evidence clock. */
  failedPollAt?: number;
  engine: QuotaEngine;
  accountId: string;
  /** Null with no confirmed authentication check. */
  authenticated: boolean | null;
  authCheckedAt: string | null;
  /** For negative Codex auth, false preserves an ambiguous legacy result.
      An absent marker means the row predates explicit auth provenance. */
  confirmedSignOut?: boolean;
  limits: EngineLimits | null;
  provenance: LimitsProvenance;
  observedAt: string;
  bootId: string;
  /** Usage-limit reset credits the account held at `observedAt` (issue #1373,
      Codex only). Absent on records written before the field existed and null
      when the probe carried no summary; both read as "not checked yet". */
  resetCredits?: { availableCount: number; expiresAt: number | null } | null;
  /** The provider said the limit is reached whatever the windows show; see
      `QuotaObservation.limitReached`. Absent when the reading did not say. */
  limitReached?: boolean;
  /** Independent provenance for a provider-wide Codex hold, retained while
      transcript quota windows advance after a failed live probe. */
  limitReachedObservedAt?: string;
  limitReachedSource?: "live" | "transcript" | "cache" | "unavailable";
  /** Unix-second watermark of the newest actual quota exhaustion event ever
      recorded for this account (Antigravity). Preserved across empty polls and
      expired windows so older transcripts cannot resurrect an already-reset window. */
  lastQuotaEventAt?: number;
}

export interface AccountSelectionSnapshot {
  model: string | null;
  selectedAccountId: string;
  selectedAt: string;
  reason: "headroom" | "unknown-capacity";
  thresholdPercent: 100;
  observationAt: string | null;
  authCheckedAt: string | null;
  observationFresh: boolean;
  authFresh: boolean;
  windows: Array<{ name: "session" | "weekly" | "tier"; usedPercent: number | null; resetsAt: number | null }>;
}

function normalizedAccountSelection(value: unknown): AccountSelectionSnapshot | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (typeof row.selectedAccountId !== "string" || !row.selectedAccountId.trim() || row.selectedAccountId.length > 128
    || !(row.model === null || typeof row.model === "string" && row.model.length <= 120)
    || typeof row.selectedAt !== "string" || !Number.isFinite(Date.parse(row.selectedAt))
    || (row.reason !== "headroom" && row.reason !== "unknown-capacity") || row.thresholdPercent !== 100
    || !(row.observationAt === null || typeof row.observationAt === "string" && Number.isFinite(Date.parse(row.observationAt)))
    || !(row.authCheckedAt === null || typeof row.authCheckedAt === "string" && Number.isFinite(Date.parse(row.authCheckedAt)))
    || typeof row.observationFresh !== "boolean" || typeof row.authFresh !== "boolean" || !Array.isArray(row.windows)) return undefined;
  const windows = row.windows.slice(0, 3).flatMap((item): AccountSelectionSnapshot["windows"] => {
    if (!item || typeof item !== "object") return [];
    const window = item as Record<string, unknown>;
    if (window.name !== "session" && window.name !== "weekly" && window.name !== "tier") return [];
    if (!(window.usedPercent === null || typeof window.usedPercent === "number" && Number.isFinite(window.usedPercent) && window.usedPercent >= 0 && window.usedPercent <= 100)) return [];
    if (!(window.resetsAt === null || typeof window.resetsAt === "number" && Number.isSafeInteger(window.resetsAt) && window.resetsAt >= 0)) return [];
    return [{ name: window.name, usedPercent: window.usedPercent, resetsAt: window.resetsAt }];
  });
  return { model: row.model as string | null, selectedAccountId: row.selectedAccountId, selectedAt: row.selectedAt,
    reason: row.reason, thresholdPercent: 100, observationAt: row.observationAt as string | null,
    authCheckedAt: row.authCheckedAt as string | null, observationFresh: row.observationFresh,
    authFresh: row.authFresh, windows };
}

export interface HeldDeliveryCommand {
  operationId: string;
  /** #1560: an injection's reservation records that it IS an injection. The
      kind is load-bearing on replay — a reservation replayed as a `send` would
      turn "append this to the thread" into "answer this", which is a different
      instruction to the model and a turn the operator never asked for. */
  kind: "send" | "steer" | "inject";
  policy: "queue" | "context-or-queue" | "steer-if-active" | "steer-or-queue" | "interrupt-active";
  turnId?: string | null;
  onlyIfIdle?: import("@/lib/runtime/contracts").RuntimeIdleKillFence;
  /** Message authorship stamped at admission (#1117), persisted on the held
      record so a migration-held delivery replays with the same attribution.
      Ordinary sends retain stamp-upgrade compatibility outside the request
      digest. Orchestrator relay receipts additionally compare this durable
      origin: a different sender must never inherit their operation. */
  origin?: MessageOrigin;
  /** When the work this message continues was admitted, where that is earlier
      than the message itself: the controller's follow-up to a stage attempt
      carries the attempt's admission. An update drain holds autonomous work
      admitted after it began, and reads this to tell a continuation of its
      original cohort from a fresh start. Outside the request digest. */
  cohortAt?: string;
  /** Privacy revision checked when a pipeline's first message is dispatched. */
  roleMemoryRevision?: string;
}

export interface HeldDeliveryCommandInput {
  operationId?: string;
  kind?: HeldDeliveryCommand["kind"];
  policy?: HeldDeliveryCommand["policy"];
  turnId?: string | null;
  onlyIfIdle?: HeldDeliveryCommand["onlyIfIdle"];
  origin?: MessageOrigin;
  cohortAt?: string;
  roleMemoryRevision?: string;
}

export interface HeldDelivery {
  id: string;
  conversationId: ViewerConversationId;
  runtimeConversationId: ViewerConversationId;
  text: string;
  createdAt: string;
  clientMessageId: string | null;
  /** Image payload bytes stay request-local; these reservations can only be retried by the client. */
  payloadKind: "text" | "ephemeral-images" | "ephemeral-text" | "runtime-images";
  runtimeImages: StructuredImageRef[];
  contentDigest: string | null;
  /** Inbox files already materialized for an ambiguous request-local attempt. */
  artifactPaths: string[];
  command: HeldDeliveryCommand;
  requestDigest: string | null;
  /** Durable evidence that this reservation admitted a reclaimed-host resume
      before its runtime owner was published. */
  recoveryIntent?: "reclaimed-host" | null;
  state: "held" | "assigned" | "delivered" | "failed" | "delivery-uncertain";
  /** The operation id of the migration that held this delivery (#1705). Set
      while `held` because a migration was in flight; a cancel, withdrawal or
      supersede of that migration touches only the deliveries it fenced. Absent
      on records written before it existed. */
  fencedBy?: string | null;
  /** What a held reservation waits for, recorded when the hold is placed so
      the receipt can name it: the conversation is switching accounts and the
      message goes out right after. Cleared once it is assigned to a host. */
  waitReason?: "switching-accounts" | null;
  /** Admission order within the conversation (#1709), assigned once in the
      transaction that creates the reservation and kept by every replay. A
      record without it was written before it existed. */
  admissionSeq?: number;
  generationId: string | null;
  attempts: number;
  assignedAt: string | null;
  deliveredAt: string | null;
  error: string | null;
  primaryFailure?: RuntimeDeliveryFailure;
}

export interface SuccessorProviderPort {
  /** Allows controlled fixtures and legacy adapters to supply a source without a filesystem transcript. */
  virtualSource?: true;
  /** A definitive refusal leaves no running successor. Report an unresolved
      creation as pending or unknown so recovery retains its reservation. */
  create(input: {
    engine: MigrationEngine;
    operationId: string;
    conversationId: ViewerConversationId;
    source: NativeGeneration;
    targetAccountId: string;
    /** Re-read operation and source custody immediately before provider effects. */
    assertCurrent?: () => void;
    /** Persists a provider-created artifact after its path and file identity
        are validated. The write waits for the registry lock off the loop; the
        provider awaits it where it calls it, and a refusal throws. */
    recordContinuityPath(pathname: string): void | Promise<void>;
  }): Promise<ProviderReceipt>;
  verify(receipt: ProviderReceipt, input: { engine: MigrationEngine; targetAccountId: string; launchProfile: LaunchProfile; assertCurrent?: () => void }): Promise<void>;
  publishHost?(receipt: ProviderReceipt, input: {
    engine: MigrationEngine;
    conversationId: ViewerConversationId;
    targetAccountId: string;
    launchProfile: LaunchProfile;
    ownsOperation?: () => Promise<boolean>;
    assertCurrent?: () => void;
  }): Promise<void>;
  cleanup?(receipt: ProviderReceipt): Promise<void>;
}

/** Transitional copy-only fake supported by the legacy coordinator wrapper. */
export interface HistoryCopyPort {
  copy(input: { engine: MigrationEngine; sourcePath: string; targetHome: string; conversationId: ViewerConversationId }): Promise<{ nativeId: string; path: string }>;
}
