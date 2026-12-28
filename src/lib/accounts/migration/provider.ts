import { createInterface } from "node:readline";
import { learnedRulesForLaunchProfile, memoryStartIdentity, roleMemoryProfileForIdentity } from "@/lib/memory/roleLaunch";
import { confirmMemoryDelivery, type MemoryDeliveryReceipt } from "@/lib/memory/deliveryLedger";
import { stageGitEnvironment } from "@/lib/runtime/stageGitEnvironment";
import { storedOperatorRoot } from "@/lib/memory/operatorMemory";
import crypto from "node:crypto";
import fs from "node:fs";
import { launchedWorkerFromRecords } from "@/lib/agent/launchedWorker";
import { sessionOriginFor } from "@/lib/agent/pluginAllowlist";
import path from "node:path";
import { yieldToRuntime } from "@/lib/cooperative";

import { accountManager } from "@/lib/accounts/manager";
import { successorRefusal } from "@/lib/links/adoptionGuard";
import type { AccountContext, AccountManager } from "@/lib/accounts/contracts";
import { CodexAppServerClient, CodexAppServerError } from "@/lib/accounts/codexAppServer";
import { realClaudeLoginPorts } from "@/lib/accounts/claudeLogin";
import { resumeCwd } from "@/lib/agent/cli";
import { codexNativeMemoryEnabled } from "@/lib/agent/codexSpawnPolicy";
import { normalizeClaudeLaunchModel } from "@/lib/agent/models";
import { agentRegistry, type AgentRegistry, type TmuxHostEvidence } from "@/lib/agent/registry";
import { sessionKey, sessionKeyId } from "@/lib/agent/sessionKey";
import { claudeTranscriptPath } from "@/lib/agent/transcript";
import { statePath } from "@/lib/configDir";
import { procBackend } from "@/lib/proc";
import { FileTransactionBusyError, withFileTransactionSync } from "@/lib/state/fileTransaction";
import { hotStateWriterRevision } from "@/lib/state/hotStateAuthority";
import { legacyBaselineRevision, legacyImportAllowed, type LegacyImportOutcome } from "@/lib/state/legacyImport";
import { importStateCollection, readStateImport, recordStateImportMirror, SqliteStateCollection } from "@/lib/state/sqliteStateStore";
import { assertStateMutationAllowed } from "@/lib/state/stateMutationBarrier";
import { ClaudeStreamBrokerHost } from "@/lib/runtime/claudeStreamBrokerHost";
import { launchServiceTier } from "@/lib/runtime/codexTurnProfile";
import { assertCodexLaunchProfile, assertResumedCodexAccess, codexResumeReviewer } from "@/lib/runtime/codexLaunchAccess";
import { CodexAppServerHost } from "@/lib/runtime/codexAppServerHost";
import { StructuredHostAdoptionCleanupError } from "@/lib/runtime/engineHost";
import { hasStructuredDeliveryHost, publishStructuredDeliveryHost, releaseStructuredDeliveryHost, requireStructuredDeliveryControllerPublication } from "@/lib/runtime/structuredDeliveryController";
import { bindClaudeHostPersistence, bindCodexHostPersistence, structuredHostsEnabled } from "@/lib/runtime/registry";
import { claudeHostLaunchPaths, materializeStructuredHostAccess, materializeOwnedStructuredHostAccess, tempOwnerForConversation, structuredHostAccessPolicy, structuredHostCell, prepareDiskCleanerHost } from "@/lib/runtime/structuredSpawn";
import { TELEGRAM_GRANT_REVOKED_BEFORE_LAUNCH, TELEGRAM_SEAT_INACTIVE_BEFORE_LAUNCH, type TelegramGrantCheck } from "@/lib/runtime/telegramConnectorEnv";
import { telegramWithheld } from "@/lib/runtime/telegramAuthority";
import { isCurrentOperatorSeat } from "@/lib/orchestrator/managerAuthoritySources";

import { launchProfileCodexSandbox, launchProfileEngineReadOnly, type LaunchProfile, type ProviderReceipt, type SuccessorProviderPort, type ViewerConversationId } from "./contracts";
import { forkClaudeHistoryAsync, hashValidatedHistoryAsync, HistorySecurityError, MissingSourceAncestorError, MigrationTargetUnavailableError, safeCopyHistoryAsync, validateHistorySource } from "./safeHistoryCopy";
import { validateMigrationTargetRoot } from "./targetRoot";

interface StructuredHostPublicationInput {
  receipt: ProviderReceipt;
  target: AccountContext;
  profile: LaunchProfile;
  registry: AgentRegistry;
  ownsOperation?: () => Promise<boolean>;
  assertCurrent?: () => void;
  /** The migrated conversation, whose capability the successor is launched with. */
  conversationId?: string;
}

export interface ProviderDependencies {
  accounts: Pick<AccountManager, "resolveSpawn" | "resolveTranscriptOwner">;
  startCodex(home: string, assertCurrent?: () => void): Promise<CodexAppServerClient>;
  claudeStatus(home: string): Promise<{ loggedIn: boolean; indeterminate?: boolean }>;
  /** Liveness and retirement of a successor an older release launched in a
      terminal pane. A receipt persisted before viewer-written forks still
      names such a pane; its recorded agent process answers for it. */
  verifyClaudeHost?(host: TmuxHostEvidence): Promise<boolean>;
  cancelClaude?(host: TmuxHostEvidence): Promise<boolean | PaneSuccessorCleanupResult>;
  registry?: AgentRegistry;
  claudeJournalRoot?: string;
  /** Test seam: runs after the fork is durable and before its receipt returns. */
  afterClaudeForked?(): void;
  journalRoot?: string;
  afterCodexForkCreated?(): void;
  afterCodexForkReturned?(): void;
  afterCodexCopyPublished?(): void;
  scanCodexForkArtifacts?(root: string, sourceNativeId: string, createdAtMs: number): CodexForkArtifact[];
  publishCodexHost?(input: StructuredHostPublicationInput): Promise<() => Promise<void>>;
  publishClaudeHost?(input: StructuredHostPublicationInput): Promise<() => Promise<void>>;
  now(): string;
}

export class SuccessorPendingError extends Error {
  constructor(message = "successor launch receipt is awaiting host settlement") {
    super(message);
    this.name = "SuccessorPendingError";
  }
}

export class SourceOwnershipChangedError extends Error {
  constructor() {
    super("source generation or operation ownership changed");
    this.name = "SourceOwnershipChangedError";
  }
}

export class CodexForkOutcomeUnknownError extends Error {
  constructor(message = "Codex provider fork outcome is unknown") {
    super(message);
    this.name = "CodexForkOutcomeUnknownError";
  }
}

const defaultDependencies: ProviderDependencies = {
  accounts: accountManager,
  startCodex: (home, assertCurrent) => CodexAppServerClient.start({ home, protocolProfile: "thread-control", assertCurrent }),
  claudeStatus: (home) => realClaudeLoginPorts.status(home),
  verifyClaudeHost: async (host) => paneSuccessorProcessAlive(host),
  /* No release can close a terminal pane. A successor whose process is gone
     is absent; one still running keeps the transition pending until the
     operator closes it. */
  cancelClaude: async (host) => paneSuccessorProcessAlive(host) ? "unverifiable" : "absent",
  now: () => new Date().toISOString(),
};

type PaneSuccessorCleanupResult = "cancelled" | "absent" | "unverifiable";

/** A pid that answers under an unreadable start identity (no platform reader,
    hidden /proc) proves nothing about death, so it counts as running. */
export function paneSuccessorProcessAlive(
  host: Pick<TmuxHostEvidence, "agent">,
  probe: { processIdentity(pid: number): string | null; pidAlive(pid: number): boolean } = procBackend,
): boolean {
  const { pid, startIdentity } = host.agent;
  if (startIdentity === null) return probe.pidAlive(pid);
  const identity = probe.processIdentity(pid);
  return identity === null ? probe.pidAlive(pid) : identity === startIdentity;
}

function cleanupConfirmed(result: boolean | PaneSuccessorCleanupResult | undefined): boolean {
  return result === true || result === "cancelled" || result === "absent";
}

function candidateUuid(operationId: string): string {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(operationId)) return operationId;
  const bytes = Buffer.from(crypto.createHash("sha256").update(operationId).digest().subarray(0, 16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function codexLineageCopyOperationId(sourceRoot: string, targetRoot: string, sourceNativeId: string): string {
  return `codex-lineage-${crypto.createHash("sha256")
    .update("codex-lineage-copy-v1\0")
    .update(sourceRoot)
    .update("\0")
    .update(targetRoot)
    .update("\0")
    .update(sourceNativeId)
    .digest("hex")}`;
}

function assertRegisteredRoots(source: AccountContext | null, target: AccountContext, sourcePath: string): AccountContext {
  if (!source || source.engine !== target.engine) throw new Error("source account ownership is unavailable");
  validateHistorySource(sourcePath, source.transcriptRoot);
  return source;
}

function findCodexRollout(root: string, nativeId: string): string {
  const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  let visited = 0;
  while (stack.length) {
    const current = stack.pop()!;
    if (current.depth > 6) continue;
    for (const entry of fs.readdirSync(current.dir, { withFileTypes: true })) {
      if (++visited > 20_000) throw new Error("forked Codex history was not found within the scan bound");
      const candidate = path.join(current.dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) stack.push({ dir: candidate, depth: current.depth + 1 });
      else if (entry.isFile() && entry.name.endsWith(`${nativeId}.jsonl`)) return candidate;
    }
  }
  throw new Error("forked Codex history was not found");
}

async function findCodexLineageRollout(root: string, nativeId: string): Promise<string> {
  let canonicalRoot: string;
  try { canonicalRoot = fs.realpathSync(root); }
  catch { throw new HistorySecurityError("unsafe-source"); }
  const pending = [{ dir: root, depth: 0 }];
  let visited = 0;
  let incomplete = false;
  while (pending.length) {
    const current = pending.pop()!;
    if (current.depth > 6) { incomplete = true; continue; }
    let directory: fs.Dir;
    try {
      if (fs.realpathSync(current.dir) !== path.join(canonicalRoot, path.relative(root, current.dir))) throw new HistorySecurityError("unsafe-source");
      directory = await fs.promises.opendir(current.dir);
    }
    catch { throw new HistorySecurityError("unsafe-source"); }
    try {
      for await (const entry of directory) {
        if (++visited > CODEX_FORK_SCAN_LIMIT) throw new HistorySecurityError("history-too-large");
        const candidate = path.join(current.dir, entry.name);
        if (entry.isSymbolicLink()) { incomplete = true; continue; }
        if (entry.isDirectory()) pending.push({ dir: candidate, depth: current.depth + 1 });
        else if (entry.isFile() && entry.name.endsWith(`${nativeId}.jsonl`)) return candidate;
      }
    } catch (error) {
      if (error instanceof HistorySecurityError) throw error;
      throw new HistorySecurityError("unsafe-source");
    }
  }
  if (incomplete) throw new HistorySecurityError("unsafe-source");
  throw new MissingSourceAncestorError(nativeId);
}

/** Read-only admission. Copying still validates the bytes it actually stages. */
export async function preflightCodexSource(
  source: Pick<import("./contracts").NativeGeneration, "id" | "path" | "accountId">,
  accounts: Pick<AccountManager, "resolveTranscriptOwner"> = accountManager,
  assertCurrent: () => void = () => {},
): Promise<void> {
  const owner = accounts.resolveTranscriptOwner("codex", source.path);
  if (!owner || owner.engine !== "codex" || owner.accountId !== source.accountId) throw new HistorySecurityError("unsafe-source");
  const assertOwner = () => {
    assertCurrent();
    const current = accounts.resolveTranscriptOwner("codex", source.path);
    if (!current || current.engine !== owner.engine || current.accountId !== owner.accountId
      || current.home !== owner.home || current.transcriptRoot !== owner.transcriptRoot) throw new HistorySecurityError("unsafe-source");
  };
  const visited = new Set<string>();
  let ancestor: { id: string; path: string } | null = source;
  try {
    while (ancestor) {
      assertOwner();
      if (visited.has(ancestor.id) || visited.size >= 128) throw new HistorySecurityError("unsafe-source");
      visited.add(ancestor.id);
      validateHistorySource(ancestor.path, owner.transcriptRoot);
      const metadata = readCodexSessionMeta(ancestor.path);
      if (metadata?.id !== ancestor.id) throw new HistorySecurityError("unsafe-source");
      await yieldToRuntime();
      assertOwner();
      if (!metadata.forkedFromId) return;
      const pathname = await findCodexLineageRollout(owner.transcriptRoot, metadata.forkedFromId);
      assertOwner();
      ancestor = { id: metadata.forkedFromId, path: pathname };
    }
  } finally { assertOwner(); }
}

function sourceAccess(profile?: LaunchProfile) {
  return profile && [profile.cwd, profile.sandbox, profile.readOnly, profile.permissionMode, profile.allowSubagents,
    profile.codexApprovalsReviewer, profile.ownerRelayHandoffOnly, profile.agentMemoryRoleParams?.mode];
}

/** Pin access and host custody. Inventory can still update the title and progress. */
export function captureCodexSourceAuthority(
  registry: AgentRegistry,
  conversationId: ViewerConversationId,
  source: Pick<import("./contracts").NativeGeneration, "id" | "path" | "accountId">,
): () => void {
  const read = () => {
    const snapshot = registry.conversationDeliverySnapshot({ conversationId });
    const current = snapshot.conversations[conversationId]?.generations.at(-1);
    const entry = snapshot.entries[sessionKeyId({ engine: "codex", sessionId: source.id })];
    if (!current || current.id !== source.id || current.path !== source.path || current.accountId !== source.accountId) return null;
    return JSON.stringify([sourceAccess(current.launchProfile), sourceAccess(entry?.launchProfile), entry?.structuredHostOperationId,
      entry?.artifactPath, entry?.accountId, entry?.claimOwner, entry?.claimEpoch,
      entry?.host, entry?.structuredHost?.writerClaimEpoch, entry?.structuredHost?.endpoint, entry?.structuredHost?.process]);
  };
  const captured = read();
  return () => {
    if (captured === null || read() !== captured) throw new SourceOwnershipChangedError();
  };
}

interface CodexSessionMeta {
  id: string;
  forkedFromId: string | null;
}

interface CodexForkArtifact {
  id: string;
  path: string;
}

/** File identity of the source transcript at the moment a fork copied it. A
    rollout is append-only, so a later size or mtime means the source has gained
    turns the fork does not carry. */
interface CodexSourceIdentity {
  size: number;
  mtimeMs: number;
}

interface CodexProviderOperationJournal {
  version: 1;
  operationId: string;
  /** The conversation this operation moves. Journals written before issue #708
      have none, and are then invisible to cross-operation fork recovery. */
  conversationId: string | null;
  sourceNativeId: string;
  sourceRoot: string;
  targetRoot: string;
  createdAtMs: number;
  /** Earliest uncertain fork request that still needs recovery scanning. Unlike
      `forkRequestedAtMs`, this survives an explicit operator retry so a late
      artifact from any earlier attempt is adopted or retained as continuity. */
  forkRecoveryFloorMs: number | null;
  forkRequestedAtMs: number | null;
  fork: CodexForkArtifact | null;
  /** The source identity `fork` was taken from, observed just before the fork
      was requested. `null` means no attempt ever observed it — journals written
      before this field existed, and forks found only by disk scan — and an
      unobserved source cannot be proven stale, so those are reused as before. */
  forkSource: CodexSourceIdentity | null;
  /** Forks this operation stopped using: an earlier attempt's fork the source
      has since advanced past, and the losers of the newest-wins ambiguity rule.
      Nothing here is ever removed from disk; the list is what keeps them named
      as the conversation's continuity on every replay. */
  supersededForks: CodexForkArtifact[];
}

const CODEX_META_SCAN_BYTES = 256 * 1024;
/** Directory-entry bound on a fork-recovery scan. A cross-operation scan walks
    an account's whole session tree, so it is bounded the same way the rollout
    lookup is; running short returns the candidates found rather than throwing,
    because a partial recovery still beats forking again. */
const CODEX_FORK_SCAN_LIMIT = 20_000;
const CODEX_OPERATION_LOCK_ATTEMPTS = 24_000;
const CODEX_OPERATION_LOCK_WAIT_MS = 5;
const CODEX_OPERATION_LOCK_STALE_MS = 30_000;

interface CodexOperationLockOwner {
  pid: number;
  startIdentity: string | null;
  token: string;
}

function providerLockOwnerIsStale(filename: string): boolean {
  try {
    const owner = JSON.parse(fs.readFileSync(filename, "utf8")) as Partial<CodexOperationLockOwner>;
    if (!Number.isInteger(owner.pid) || !owner.pid || owner.pid < 1) {
      return Date.now() - fs.statSync(filename).mtimeMs > CODEX_OPERATION_LOCK_STALE_MS;
    }
    if (!procBackend.pidAlive(owner.pid)) return true;
    if (typeof owner.startIdentity === "string") {
      const currentIdentity = procBackend.processIdentity(owner.pid);
      return currentIdentity !== null && currentIdentity !== owner.startIdentity;
    }
    return Date.now() - fs.statSync(filename).mtimeMs > CODEX_OPERATION_LOCK_STALE_MS;
  } catch {
    try { return Date.now() - fs.statSync(filename).mtimeMs > CODEX_OPERATION_LOCK_STALE_MS; } catch { return false; }
  }
}

function removeProviderLockIfOwned(filename: string, token: string): void {
  try {
    const owner = JSON.parse(fs.readFileSync(filename, "utf8")) as Partial<CodexOperationLockOwner>;
    if (owner.token === token) fs.rmSync(filename, { force: true });
  } catch { /* another owner already recovered the lease */ }
}

function ensureDurableDirectory(directory: string): void {
  const missing: string[] = [];
  let current = path.resolve(directory);
  while (!fs.existsSync(current)) {
    missing.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (const pathname of missing.reverse()) {
    try { fs.mkdirSync(pathname, { mode: 0o700 }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const descriptor = fs.openSync(path.dirname(pathname), "r");
    try { fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
    const created = fs.openSync(pathname, "r");
    try { fs.fsyncSync(created); } finally { fs.closeSync(created); }
  }
}

function assertProviderLockOwned(filename: string, token: string): void {
  try {
    const owner = JSON.parse(fs.readFileSync(filename, "utf8")) as Partial<CodexOperationLockOwner>;
    if (owner.token === token) return;
  } catch { /* handled by the fenced error below */ }
  throw new Error("Codex provider operation lease was lost");
}

/**
 * A fresh spawn capability for the migrated conversation, as boot adoption
 * mints one for every host it starts. It is how the successor names itself to
 * the Viewer: the stdio MCP server can also find it by process ancestry, the
 * shared HTTP endpoint only by this.
 *
 * The pending digest is durable beside the predecessor's until commit.
 * A failed or discarded successor removes only its own pending identity
 * (`restore`); a later launch's identity remains intact. A conversation the
 * registry cannot find gets none, and its launch keeps the stdio server.
 */
export async function successorCapability(input: StructuredHostPublicationInput, engine: "claude" | "codex"): Promise<{ capability: string | null; restore: () => Promise<void> }> {
  const minted = input.conversationId
    ? await input.registry.deliveryWriteOrBusy({ label: "registry.successor-capability", operationId: input.receipt.operationId }, () => {
      input.assertCurrent?.();
      const refused = successorRefusal(input, engine, input.registry.readOnlySnapshot());
      if (refused) throw new Error(refused.error);
      return input.registry.stageSpawnCapabilityForConversation(input.conversationId!, input.receipt.operationId);
    })
    : null;
  let restored = false;
  return {
    capability: minted?.capability ?? null,
    restore: async () => {
      if (!minted || restored) return;
      await input.registry.deliveryWriteOrBusy({ label: "registry.successor-capability-restore", operationId: input.receipt.operationId }, () =>
        input.registry.discardSpawnCapabilityForOperation(input.receipt.operationId, minted.digest));
      restored = true;
    },
  };
}

/**
 * What a recovery relaunch re-checks before its engine starts, for the
 * successor: the profile it was handed was read when the migration began, and
 * the conversation's own record is the grant. A grant withdrawn since then
 * refuses the launch, and so does a seat child whose seat has moved on.
 */
function successorTelegramGrantCheck(input: StructuredHostPublicationInput): TelegramGrantCheck | undefined {
  if (!input.profile.mcpServers.includes("telegram")) return undefined;
  return () => {
    const profile = input.conversationId
      ? input.registry.conversation(input.conversationId as ViewerConversationId)?.generations.at(-1)?.launchProfile
      : null;
    if (!profile?.mcpServers.includes("telegram")) throw new Error(TELEGRAM_GRANT_REVOKED_BEFORE_LAUNCH);
    if (profile.parentConversationId && !isCurrentOperatorSeat(profile.parentConversationId, input.registry)) {
      throw new Error(TELEGRAM_SEAT_INACTIVE_BEFORE_LAUNCH);
    }
    if (telegramWithheld(id => input.registry.conversation(id as ViewerConversationId), input.conversationId)) return "withheld";
  };
}

async function publishCodexSuccessorHost(input: StructuredHostPublicationInput): Promise<() => Promise<void>> {
  if (input.ownsOperation && !await input.ownsOperation()) return async () => {};
  input.assertCurrent?.();
  if (!structuredHostsEnabled()) return async () => {};
  assertCodexLaunchProfile(input.profile);
  const key = sessionKey("codex", input.receipt.nativeId);
  if (!key) throw new Error("successor Codex thread identity is invalid");
  if (hasStructuredDeliveryHost(key)) return async () => { await releaseStructuredDeliveryHost(key); };

  /* M.4 seam 5 (docs/design/linked-installs.md): a successor is a new
     process for every task the conversation holds. Refused before the claim,
     so nothing is started and the predecessor keeps serving. */
  const refused = successorRefusal(input, "codex", input.registry.readOnlySnapshot());
  if (refused) throw new Error(refused.error);
  /* The successor runs in the cell a fresh launch of this conversation gets;
     work that cannot be contained is refused here, before anything starts. */
  const memoryCell = structuredHostCell(input.registry, "codex", input.receipt.operationId, input.conversationId as ViewerConversationId | undefined);
  const entry = await input.registry.deliveryWriteOrBusy({ label: "registry.upsert" }, () => {
    input.assertCurrent?.();
    const refused = successorRefusal(input, "codex", input.registry.readOnlySnapshot());
    if (refused) throw new Error(refused.error);
    const existing = input.registry.readOnlySnapshot().entries[sessionKeyId(key)];
    return input.registry.upsert({
      ...(existing ?? {
        key,
        status: "unhosted" as const,
        host: null,
        claimEpoch: 0,
        claimOwner: null,
        pendingAction: null,
      }),
      key,
      artifactPath: input.receipt.path,
      cwd: input.profile.cwd,
      accountId: input.target.accountId,
      launchProfile: input.profile,
      structuredHostOperationId: input.receipt.operationId,
    });
  });
  if (!entry.structuredHost) {
    await input.registry.deliveryWriteOrBusy({ label: "registry.setStructuredHost" }, () => {
      input.assertCurrent?.();
      const refused = successorRefusal(input, "codex", input.registry.readOnlySnapshot());
      if (refused) throw new Error(refused.error);
      if (!input.registry.readOnlySnapshot().entries[sessionKeyId(key)]?.structuredHost) {
        input.registry.setStructuredHost(key, {
          kind: "codex-app-server",
          endpoint: "stdio:pending",
          process: null,
          eventCursor: 0,
          protocolVersion: null,
          writerClaimEpoch: entry.claimEpoch,
          activeTurnRef: null,
          pendingAttention: [],
          activeFlags: [],
        }, "unhosted");
      }
    });
  }
  const owner = { pid: process.pid, startIdentity: procBackend.processIdentity(process.pid) };
  const claimed = await input.registry.deliveryWriteOrBusy({ label: "registry.claimStructuredHost" }, () => {
    input.assertCurrent?.();
    const refused = successorRefusal(input, "codex", input.registry.readOnlySnapshot());
    if (refused) throw new Error(refused.error);
    return input.registry.claimStructuredHost(key, owner, { allowUnhosted: true });
  });
  if (!claimed?.claimOwner) throw new Error("successor Codex structured host claim is unavailable");
  const claimOwner = claimed.claimOwner;

  const assertAdoptionCurrent = () => {
    input.assertCurrent?.();
    if (!input.registry.ownsStructuredHostClaim(key, claimOwner, claimed.claimEpoch)) {
      throw new Error("successor host claim changed during adoption");
    }
  };

  const approvalPolicy = input.profile.permissionMode ?? "never";
  let host: CodexAppServerHost | null = null;
  let stopPersistence = () => {};
  let unregister = async () => {};
  let identity: Awaited<ReturnType<typeof successorCapability>> | null = null;
  let access: ReturnType<typeof materializeStructuredHostAccess>;
  try {
    identity = await successorCapability(input, "codex");
    assertAdoptionCurrent();
    const guard = await stageGitEnvironment(input.registry, input.conversationId, input.receipt.operationId, input.profile.cwd);
    access = await materializeOwnedStructuredHostAccess(
      structuredHostAccessPolicy(input.profile),
      { ...input.target.env, ...guard },
      identity.capability,
      () => {
        assertAdoptionCurrent();
        return tempOwnerForConversation(input.registry, input.conversationId, input.receipt.nativeId, guard.LLV_STAGE_GIT_RECEIPT);
      },
    );
  } catch (error) {
    /* Nothing was started: release the claim and discard the pending identity,
       as on the Claude path, where this step also sits inside the try. */
    (await input.registry.deliveryWriteOrBusy({ label: "registry.releaseStructuredHostClaim" }, input.registry.releaseStructuredHostClaim.bind(input.registry, key, claimed.claimOwner, claimed.claimEpoch)));
    await identity?.restore();
    throw error;
  }
  try {
    // A migration successor never widens native delegation, regardless of the
    // source profile, so its memories feature follows that denied policy.
    assertAdoptionCurrent();
    const nativeMemoryEnabled = await codexNativeMemoryEnabled(input.target.home, false, input.profile.cleanMemory === true);
    let memoryDelivery: MemoryDeliveryReceipt | undefined;
    const developerInstructions = await learnedRulesForLaunchProfile(input.profile, { engine: "codex", ...memoryStartIdentity(input.registry, input.conversationId, input.receipt.path), cwd: input.profile.cwd, home: input.target.home, env: access.env, nativeMemoryEnabled }, receipt => { memoryDelivery = receipt; });
    if (input.ownsOperation && !await input.ownsOperation()
      || !input.registry.ownsStructuredHostClaim(key, claimed.claimOwner, claimed.claimEpoch)) throw Error("successor ownership changed during memory preparation");
    assertAdoptionCurrent();
    const migrating = input.conversationId ? input.registry.conversation(input.conversationId as ViewerConversationId) : null;
    const options = {
      assertCurrent: assertAdoptionCurrent,
      cwd: input.profile.cwd,
      codexHome: input.target.home,
      cleanMemory: input.profile.cleanMemory === true,
      nativeMemoryEnabled,
      omitSkillsInstructions: input.profile.omitSkillsInstructions === true || sessionOriginFor(migrating ?? {}) === "delegated",
      /* The source path: a seat stays designated under it until the move settles. */
      launchedWorker: launchedWorkerFromRecords(migrating, null, migrating?.generations.at(-1)?.path ?? input.receipt.path),
      developerInstructions,
      fileAuthCredentials: input.target.kind === "managed",
      model: input.profile.model ?? undefined,
      effort: input.profile.effort ?? undefined,
      serviceTier: launchServiceTier(input.profile),
      ...access.codex,
      ...access.host,
      approvalPolicy,
      approvalsReviewer: codexResumeReviewer(input.profile),
      initialEventCursor: claimed.structuredHost?.eventCursor,
      env: access.env,
      ...(memoryCell ? { memoryCell } : {}),
    };
    if (input.profile.agentMemoryRoleParams?.mode === "disk") {
      const cleanerReceipt = input.conversationId
        ? input.registry.diskCleanerReceiptForConversation(input.conversationId)
        : input.registry.spawnReceiptForHost(key);
      if (!cleanerReceipt) throw new Error("disk cleaner launch receipt is unavailable during account migration");
      await prepareDiskCleanerHost({ engine: "codex", receipt: cleanerReceipt, spec: { cwd: input.profile.cwd, launchProfile: input.profile }, registry: input.registry }, access, options, cleanerReceipt, true);
      assertAdoptionCurrent();
    }
    host = await CodexAppServerHost.adopt(input.receipt.nativeId, options);
    assertAdoptionCurrent();
    stopPersistence = await bindCodexHostPersistence(
      input.registry,
      key,
      host,
      claimed.claimOwner,
      claimed.claimEpoch,
    );
    assertAdoptionCurrent();
    await confirmMemoryDelivery(memoryDelivery);
    assertAdoptionCurrent();
    unregister = await publishStructuredDeliveryHost({ key, host }, input.ownsOperation);
    assertAdoptionCurrent();
  } catch (error) {
    if (!host && error instanceof StructuredHostAdoptionCleanupError
      && error.host instanceof CodexAppServerHost) {
      host = error.host;
      stopPersistence = await bindCodexHostPersistence(
        input.registry,
        key,
        host,
        claimed.claimOwner,
        claimed.claimEpoch,
        "dead",
      );
      await host.release();
      await stopPersistence();
      await identity?.restore();
      throw error;
    }
    await unregister();
    if (host) await host.release();
    else access.cleanup();
    await stopPersistence();
    (await input.registry.deliveryWriteOrBusy({ label: "registry.releaseStructuredHostClaim" }, input.registry.releaseStructuredHostClaim.bind(input.registry, key, claimed.claimOwner, claimed.claimEpoch)));
    await identity?.restore();
    throw error;
  }
  const publishedHost = host;
  return async () => {
    await unregister();
    await publishedHost.release();
    await stopPersistence();
    await identity?.restore();
  };
}

async function publishClaudeSuccessorHost(
  input: StructuredHostPublicationInput & {
    cancelClaude: NonNullable<ProviderDependencies["cancelClaude"]>;
  },
): Promise<() => Promise<void>> {
  if (input.ownsOperation && !await input.ownsOperation()) return async () => {};
  if (!structuredHostsEnabled()) return async () => {};
  const key = sessionKey("claude", input.receipt.nativeId);
  if (!key) throw new Error("successor Claude session identity is invalid");
  if (hasStructuredDeliveryHost(key)) return async () => { await releaseStructuredDeliveryHost(key); };
  requireStructuredDeliveryControllerPublication();

  /* M.4 seam 5 (docs/design/linked-installs.md): a successor is a new
     process for every task the conversation holds. Refused before the claim,
     so nothing is started and the predecessor keeps serving. */
  const refused = successorRefusal(input, "claude", input.registry.readOnlySnapshot());
  if (refused) throw new Error(refused.error);
  /* The successor runs in the cell a fresh launch of this conversation gets;
     work that cannot be contained is refused here, before anything starts. */
  const memoryCell = structuredHostCell(input.registry, "claude", input.receipt.operationId, input.conversationId as ViewerConversationId | undefined);
  const entry = await input.registry.deliveryWriteOrBusy({ label: "registry.upsert" }, () => {
    const refused = successorRefusal(input, "claude", input.registry.readOnlySnapshot());
    if (refused) throw new Error(refused.error);
    const existing = input.registry.readOnlySnapshot().entries[sessionKeyId(key)];
    return input.registry.upsert({
      ...(existing ?? {
        key,
        status: "unhosted" as const,
        host: null,
        claimEpoch: 0,
        claimOwner: null,
        pendingAction: null,
      }),
      key,
      artifactPath: input.receipt.path,
      cwd: input.profile.cwd,
      accountId: input.target.accountId,
      launchProfile: input.profile,
      structuredHostOperationId: input.receipt.operationId,
    });
  });
  if (!entry.structuredHost) {
    await input.registry.deliveryWriteOrBusy({ label: "registry.setStructuredHost" }, () => {
      const refused = successorRefusal(input, "claude", input.registry.readOnlySnapshot());
      if (refused) throw new Error(refused.error);
      if (!input.registry.readOnlySnapshot().entries[sessionKeyId(key)]?.structuredHost) {
        input.registry.setStructuredHost(key, {
          kind: "claude-broker",
          endpoint: "stdio:pending",
          process: null,
          eventCursor: 0,
          protocolVersion: null,
          writerClaimEpoch: entry.claimEpoch,
          activeTurnRef: null,
          pendingAttention: [],
          activeFlags: [],
        }, "unhosted");
      }
    });
  }
  const owner = { pid: process.pid, startIdentity: procBackend.processIdentity(process.pid) };
  const claimed = await input.registry.deliveryWriteOrBusy({ label: "registry.claimStructuredHost" }, () => {
    const refused = successorRefusal(input, "claude", input.registry.readOnlySnapshot());
    if (refused) throw new Error(refused.error);
    return input.registry.claimStructuredHost(key, owner, { allowUnhosted: true });
  });
  if (!claimed?.claimOwner) throw new Error("successor Claude structured host claim is unavailable");

  let host: ClaudeStreamBrokerHost | null = null;
  let stopPersistence = () => {};
  let unregister = async () => {};
  let access: ReturnType<typeof materializeStructuredHostAccess> | null = null;
  let identity: Awaited<ReturnType<typeof successorCapability>> | null = null;
  try {
    if (input.receipt.host.kind !== "claude-fork") {
      const tmuxHost = claudeTmuxHostFromReceipt(input.receipt);
      const cancelled = await input.cancelClaude(tmuxHost);
      if (!cleanupConfirmed(cancelled)) throw new Error("successor Claude host transition is still pending");
    }
    // Retirement awaits external cleanup. The operation and its account grant
    // must still own this successor before any native process can start.
    if (input.ownsOperation && !await input.ownsOperation()) {
      (await input.registry.deliveryWriteOrBusy({ label: "registry.releaseStructuredHostClaim" }, input.registry.releaseStructuredHostClaim.bind(input.registry, key, claimed.claimOwner, claimed.claimEpoch)));
      return async () => {};
    }
    identity = await successorCapability(input, "claude");
    const guard = await stageGitEnvironment(input.registry, input.conversationId, input.receipt.operationId, input.profile.cwd);
    access = await materializeOwnedStructuredHostAccess(
      structuredHostAccessPolicy(input.profile),
      { ...input.target.env, ...guard },
      identity.capability,
      () => tempOwnerForConversation(input.registry, input.conversationId, input.receipt.nativeId, guard.LLV_STAGE_GIT_RECEIPT),
    );
    const launchPaths = claudeHostLaunchPaths(input.target);
    let memoryDelivery: MemoryDeliveryReceipt | undefined;
    const appendSystemPrompt = await learnedRulesForLaunchProfile(input.profile, { engine: "claude", ...memoryStartIdentity(input.registry, input.conversationId, input.receipt.path), cwd: input.profile.cwd, home: input.target.home, env: access.env, claudeSettingsPath: launchPaths.spawnPolicyBaseSettingsPath, providerAccount: Boolean(input.target.claudeProvider) }, receipt => { memoryDelivery = receipt; });
    if (input.ownsOperation && !await input.ownsOperation()
      || !input.registry.ownsStructuredHostClaim(key, claimed.claimOwner, claimed.claimEpoch)) throw Error("successor ownership changed during memory preparation");
    host = await ClaudeStreamBrokerHost.adopt(input.receipt.nativeId, {
      cwd: input.profile.cwd,
      claudeProjectsDir: input.target.transcriptRoot,
      cleanMemory: input.profile.cleanMemory === true,
      appendSystemPrompt,
      /* The successor is a re-host like any other, so it carries the grant the
         row already holds, the same way boot adoption and a fresh spawn do
         (#1732). The durable profile's list is already bounded by
         `grantedMcpServers`, so replaying it can only narrow, never widen.
         `allowSubagents` is deliberately not replayed here: it has no such
         bound, and widening native sub-agents is not a re-host's decision. */
      ...launchPaths,
      mcpServers: input.profile.mcpServers,
      /* The Telegram tool is optional, so with Telegram disconnected the
         successor starts without the tool for this run, as any launch does. */
      validateTelegramGrant: successorTelegramGrantCheck(input),
      env: access.env,
      /* Transcripts keep dated provider ids the CLI may refuse as a launch
         argument; the launcher that used to project them is gone, so the
         projection happens here. Unknown ids omit --model. */
      model: normalizeClaudeLaunchModel(input.profile.model) ?? undefined,
      effort: input.profile.effort ?? undefined,
      readOnly: launchProfileEngineReadOnly(input.profile),
      restricted: input.profile.sandbox === "restricted",
      permissionMode: input.profile.permissionMode ?? undefined,
      initialEventCursor: claimed.structuredHost?.eventCursor,
      ...access.host,
      ...(memoryCell ? { memoryCell } : {}),
    });
    stopPersistence = await bindClaudeHostPersistence(
      input.registry,
      key,
      host,
      claimed.claimOwner,
      claimed.claimEpoch,
    );
    if (input.ownsOperation && !await input.ownsOperation()
      || !input.registry.ownsStructuredHostClaim(key, claimed.claimOwner, claimed.claimEpoch)) throw Error("successor ownership changed during host adoption");
    await confirmMemoryDelivery(memoryDelivery);
    unregister = await publishStructuredDeliveryHost({ key, host }, input.ownsOperation);
  } catch (error) {
    if (!host && error instanceof StructuredHostAdoptionCleanupError
      && error.host instanceof ClaudeStreamBrokerHost) {
      host = error.host;
      stopPersistence = await bindClaudeHostPersistence(
        input.registry,
        key,
        host,
        claimed.claimOwner,
        claimed.claimEpoch,
        "dead",
      );
      await host.release();
      await stopPersistence();
      await identity?.restore();
      throw error;
    }
    await unregister();
    if (host) await host.release();
    else access?.cleanup();
    await stopPersistence();
    (await input.registry.deliveryWriteOrBusy({ label: "registry.releaseStructuredHostClaim" }, input.registry.releaseStructuredHostClaim.bind(input.registry, key, claimed.claimOwner, claimed.claimEpoch)));
    await identity?.restore();
    throw error;
  }
  const publishedHost = host;
  const publishedIdentity = identity;
  return async () => {
    await unregister();
    await publishedHost.release();
    await stopPersistence();
    await publishedIdentity?.restore();
  };
}

async function waitForProviderLock(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, CODEX_OPERATION_LOCK_WAIT_MS));
}

async function withCodexOperationLease<T>(
  journalRoot: string,
  operationId: string,
  operation: (assertOwned: () => void) => Promise<T>,
): Promise<T> {
  const operationPath = operationJournalPath(journalRoot, operationId);
  const lockPath = `${operationPath}.lock`;
  const queuePath = `${operationPath}.locks`;
  ensureDurableDirectory(journalRoot);
  ensureDurableDirectory(queuePath);
  const owner: CodexOperationLockOwner = {
    pid: process.pid,
    startIdentity: procBackend.processIdentity(process.pid),
    token: crypto.randomUUID(),
  };
  const ticketPath = path.join(
    queuePath,
    `${String(Date.now()).padStart(16, "0")}-${process.pid}-${owner.token}.json`,
  );
  fs.writeFileSync(ticketPath, JSON.stringify(owner), { encoding: "utf8", flag: "wx", mode: 0o600 });
  try {
    for (let attempt = 0; attempt < CODEX_OPERATION_LOCK_ATTEMPTS; attempt += 1) {
      try { fs.utimesSync(ticketPath, new Date(), new Date()); } catch { /* ownership is checked below */ }
      const liveTickets: string[] = [];
      for (const entry of fs.readdirSync(queuePath).filter((candidate) => candidate.endsWith(".json")).sort()) {
        const candidate = path.join(queuePath, entry);
        if (providerLockOwnerIsStale(candidate)) {
          fs.rmSync(candidate, { force: true });
          continue;
        }
        if (fs.existsSync(candidate)) liveTickets.push(candidate);
      }
      if (liveTickets[0] !== ticketPath) {
        await waitForProviderLock();
        continue;
      }
      let descriptor: number;
      try {
        descriptor = fs.openSync(lockPath, "wx", 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (providerLockOwnerIsStale(lockPath)) fs.rmSync(lockPath, { force: true });
        await waitForProviderLock();
        continue;
      }
      fs.writeFileSync(descriptor, JSON.stringify(owner), "utf8");
      fs.fsyncSync(descriptor);
      const renewal = setInterval(() => {
        try {
          const timestamp = new Date();
          fs.utimesSync(lockPath, timestamp, timestamp);
          fs.utimesSync(ticketPath, timestamp, timestamp);
        } catch { /* the final ownership check fences replacement owners */ }
      }, CODEX_OPERATION_LOCK_STALE_MS / 3);
      renewal.unref();
      try {
        return await operation(() => assertProviderLockOwned(lockPath, owner.token));
      } finally {
        clearInterval(renewal);
        fs.closeSync(descriptor);
        removeProviderLockIfOwned(lockPath, owner.token);
      }
    }
    throw new Error("Codex provider operation is busy");
  } finally {
    removeProviderLockIfOwned(ticketPath, owner.token);
  }
}

function readCodexSessionMeta(pathname: string): CodexSessionMeta | null {
  let descriptor: number | null = null;
  try {
    const listed = fs.lstatSync(pathname);
    if (!listed.isFile() || listed.isSymbolicLink()) return null;
    descriptor = fs.openSync(pathname, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const buffer = Buffer.alloc(Math.min(CODEX_META_SCAN_BYTES, Math.max(1, listed.size)));
    const bytes = fs.readSync(descriptor, buffer, 0, buffer.length, 0);
    for (const line of buffer.subarray(0, bytes).toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line) as { type?: unknown; payload?: unknown };
        if (record.type !== "session_meta" || !record.payload || typeof record.payload !== "object" || Array.isArray(record.payload)) continue;
        const payload = record.payload as { id?: unknown; forked_from_id?: unknown };
        if (typeof payload.id !== "string" || !payload.id) return null;
        if (payload.forked_from_id !== undefined && payload.forked_from_id !== null
          && (typeof payload.forked_from_id !== "string" || !payload.forked_from_id)) return null;
        return {
          id: payload.id,
          forkedFromId: typeof payload.forked_from_id === "string" && payload.forked_from_id ? payload.forked_from_id : null,
        };
      } catch { /* continue through bounded metadata rows */ }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (descriptor !== null) fs.closeSync(descriptor);
  }
}

/** Exported for the bound test: the production limit needs 20k files to reach. */
export function codexForkArtifacts(
  root: string,
  sourceNativeId: string,
  createdAtMs: number,
  limit: number = CODEX_FORK_SCAN_LIMIT,
): CodexForkArtifact[] {
  const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  const artifacts: CodexForkArtifact[] = [];
  let considered = 0;
  while (stack.length) {
    const current = stack.pop()!;
    if (current.depth > 6) continue;
    for (const entry of fs.readdirSync(current.dir, { withFileTypes: true })) {
      const candidate = path.join(current.dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push({ dir: candidate, depth: current.depth + 1 });
        continue;
      }
      /* Only transcript candidates draw on the budget. Receipts, lock files and
         whatever else shares the session tree can never be a fork, so letting
         them consume it would truncate the scan short of a fork that exists. */
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      if (++considered > limit) {
        /* Running short is silent to the caller — it just sees fewer candidates
           and forks again, writing another full copy of the transcript. Say so
           once per scan, so that copy is explainable from the logs. */
        console.warn("[account-migration] Codex fork recovery scan hit its bound", {
          root,
          limit,
          found: artifacts.length,
        });
        return artifacts;
      }
      if (fs.statSync(candidate).mtimeMs < createdAtMs) continue;
      const metadata = readCodexSessionMeta(candidate);
      if (metadata?.forkedFromId === sourceNativeId) artifacts.push({ id: metadata.id, path: fs.realpathSync(candidate) });
    }
  }
  return artifacts;
}

function codexSourceIdentity(pathname: string): CodexSourceIdentity | null {
  try {
    const listed = fs.statSync(pathname);
    return listed.isFile() ? { size: listed.size, mtimeMs: listed.mtimeMs } : null;
  } catch { return null; }
}

/**
 * Has the source moved on from what this fork copied? (#708 follow-up)
 *
 * A fork is a point-in-time snapshot, and a `failed-recoverable` migration stays
 * parked while `deliveryFence` keeps letting the operator talk to the source. So
 * between the first attempt's fork and the retry that adopts it, the source can
 * gain turns the fork has never seen — and seating the successor on it would
 * drop exactly those turns.
 *
 * An unobserved source (`recorded === null`) or an unreadable one cannot be
 * proven stale, and re-forking on a guess would copy the whole history again for
 * nothing, so those keep reusing the fork.
 */
function codexForkIsStale(current: CodexSourceIdentity | null, recorded: CodexSourceIdentity | null): boolean {
  if (!current) return false;
  if (!recorded) return true;
  return current.size !== recorded.size || current.mtimeMs !== recorded.mtimeMs;
}

function mergeForkRecords(...groups: readonly (readonly CodexForkArtifact[])[]): CodexForkArtifact[] {
  const merged = new Map<string, CodexForkArtifact>();
  for (const group of groups) {
    for (const artifact of group) if (!merged.has(artifact.id)) merged.set(artifact.id, artifact);
  }
  return [...merged.values()];
}

/* ── Operation journals in SQLite (#1870, slice 7) ────────────────────────
   `migration-provider-operations/` and `migration-provider-claude-operations/`
   were one small JSON file per operation, written by temp file and rename.
   Each root now becomes one collection of the `state.sqlite` beside it, keyed
   `op:<sha256(operationId)>` — the name the file carried — with the journal as
   the row exactly as the file held it.

   The roots THEMSELVES stay directories: `withCodexOperationLease` keeps its
   per-operation lock and ticket queue in them, and a cross-process lease has
   to be claimable while the database is busy (design §2.2). Only the journals
   move, and each imported journal leaves the tombstone directory the rest of
   #1870 leaves, so a MANUAL downgrade fails with EISDIR rather than writing a
   file nothing reads.

   A release rolled back through the fence is not left with that tombstone: the
   demotion checkpoint writes every row back as its `<sha>.json` (§6.4), the
   rolled-back release runs on those files, and the next activation folds what
   it wrote there back into the collection before the tombstones return.

   One collection per root, rather than one for both: the import evidence in
   `state_imports` is per collection, and these are two independent directories
   (plus whatever root a test injects). */

interface MigrationOpRow {
  k: string;
  v: unknown;
}

function migrationOpsCollectionName(root: string): string {
  return `account_migration_ops:${path.basename(root)}`;
}

function migrationOpsDatabase(root: string): string {
  return path.join(path.dirname(root), "state.sqlite");
}

function migrationOpKey(operationId: string): string {
  return `op:${crypto.createHash("sha256").update(operationId).digest("hex")}`;
}

function isMigrationOpRow(value: unknown): value is MigrationOpRow {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
    && typeof (value as MigrationOpRow).k === "string" && Boolean((value as MigrationOpRow).k);
}

const migrationOpCollections = new Map<string, { identity: string; collection: SqliteStateCollection<MigrationOpRow> }>();

function databaseIdentity(database: string): string {
  try {
    const stat = fs.statSync(database);
    return `${stat.dev}:${stat.ino}`;
  } catch {
    return "absent";
  }
}

function openMigrationOps(root: string): SqliteStateCollection<MigrationOpRow> {
  const database = migrationOpsDatabase(root);
  const cacheKey = `${database}\u0000${root}`;
  const held = migrationOpCollections.get(cacheKey);
  if (held && held.identity === databaseIdentity(database)) return held.collection;
  const collection = new SqliteStateCollection<MigrationOpRow>(database, {
    collection: migrationOpsCollectionName(root),
    schemaVersion: 1,
    busyMessage: "conversation migration journals are busy",
    key: (row) => row.k,
    decode: (value) => (isMigrationOpRow(value) ? value : null),
    clone: (row) => structuredClone(row),
    strictDecode: true,
  });
  migrationOpCollections.set(cacheKey, { identity: databaseIdentity(database), collection });
  return collection;
}

/** The collection for `root`, importing its journal files on first use. Null
    only for a read before the import may run (an unpromoted release), where
    the caller reads the files as it always did. */
function migrationOps(root: string, purpose: "read" | "write"): SqliteStateCollection<MigrationOpRow> | null {
  const database = migrationOpsDatabase(root);
  const cacheKey = `${database}\u0000${root}`;
  const held = migrationOpCollections.get(cacheKey);
  if (held && held.identity === databaseIdentity(database)) return held.collection;
  if (!readStateImport(database, migrationOpsCollectionName(root))) {
    /* The database's own directory is the state directory, which is where the
       release target lives. Asking about the journal root instead found no
       release target there and read as "any process may import", so a release
       that was not yet promoted retired the journals of the one that was. */
    if (!legacyImportAllowed(database)) {
      if (purpose === "read") return null;
      throw new FileTransactionBusyError("conversation migration journals are waiting for release promotion");
    }
    importMigrationOperationJournals(root);
  }
  return openMigrationOps(root);
}

/** Drops this process's cached handles; tests that rebuild a state directory
    under one path call it, nothing in the product does. */
export function resetMigrationOperationStoreForTests(): void {
  migrationOpCollections.clear();
}

function journalFileNames(root: string): string[] {
  let names: string[];
  try { names = fs.readdirSync(root); } catch { return []; }
  /* `<sha>.json` only. The per-operation lease writes `<sha>.json.lock` and a
     `<sha>.json.locks` directory of tickets; neither ends in `.json`, and the
     tickets live a level down that this readdir never reaches. */
  return names.filter((name) => name.endsWith(".json"))
    .filter((name) => {
      try { return fs.lstatSync(path.join(root, name)).isFile(); } catch { return false; }
    })
    .sort();
}

function retireJournalFile(file: string, tag: string): void {
  const kept = `${file}.imported-${tag}`;
  fs.renameSync(file, fs.existsSync(kept) ? `${kept}-${process.pid}` : kept);
  fs.mkdirSync(file, { recursive: true, mode: 0o700 });
  fsyncDirectory(path.dirname(file));
}

function fsyncDirectory(directory: string): void {
  const descriptor = fs.openSync(directory, "r");
  try { fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
}

function retireJournalFiles(root: string, names: readonly string[], stamp: string): void {
  const tag = stamp.replace(/[:.]/g, "-");
  for (const name of names) {
    const file = path.join(root, name);
    try { if (fs.lstatSync(file).isFile()) retireJournalFile(file, tag); }
    catch { /* another importer retired it first */ }
  }
}

/**
 * Import one journal root once, verified, then retire each file behind a
 * tombstone. Runs under the root's own write-transaction lock, so two new-code
 * importers cannot both retire, and the import itself is idempotent: the
 * evidence row is re-checked inside the transaction that writes it.
 *
 * A record that already stands with journal files back beside it is the
 * rollback window closing: {@link checkpointMigrationOperationJournalMirrorForDemotion}
 * wrote those files for a release that predates the move, and that release has
 * been the writer since. Its writes are folded into the collection before the
 * tombstones return — dropping them would lose one fork recovery per journal —
 * except where this release rewrote the row itself after that mirror, which is
 * the newer version and keeps its place.
 */
export function importMigrationOperationJournals(root: string): { imported: boolean; rows: number } {
  const database = migrationOpsDatabase(root);
  const collection = migrationOpsCollectionName(root);
  /* Retiring live journal files is a state mutation, whoever asked (#1905). */
  assertStateMutationAllowed(path.dirname(root));
  return withFileTransactionSync(root, "conversation migration journals are busy", () => {
    const names = journalFileNames(root);
    const parsed: MigrationOpRow[] = [];
    const seen = new Set<string>();
    let bytes = 0;
    const digest = crypto.createHash("sha256");
    for (const name of names) {
      let raw: Buffer;
      try { raw = fs.readFileSync(path.join(root, name)); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "EISDIR") continue;
        throw new FileTransactionBusyError(`a conversation migration journal is unreadable for now: ${(error as Error).message}`);
      }
      bytes += raw.length;
      digest.update(name).update(raw);
      let stored: CodexProviderOperationJournal | null = null;
      try { stored = normalizeCodexOperationJournal(JSON.parse(raw.toString("utf8"))); } catch { stored = null; }
      /* A journal whose bytes no reader could use imports as nothing: the file
         is kept beside the tombstone either way, so it is never destroyed. */
      if (!stored) continue;
      const key = migrationOpKey(stored.operationId);
      if (seen.has(key)) continue;
      seen.add(key);
      parsed.push({ k: key, v: stored });
    }
    const held = readStateImport(database, collection);
    if (held) {
      const store = openMigrationOps(root);
      /* Which side of a differing row is the newer one is decided the way every
         other moved store decides it (`mergeRows`, `mergeLegacyTasks`): a row
         SQLite has not rewritten since the recorded mirror is one those files
         were written from, so the file's version is folded in; a row rewritten
         after the mirror is this release's own progress and the file beside it
         is stale, so the row stays. Without that asymmetry a mirror a demotion
         left on disk — the handover it was written for then failed, and the
         same release kept serving and kept advancing journals — folds back over
         every journal written after it and loses one fork recovery each. */
      const since = legacyBaselineRevision(held);
      let folded = 0;
      /* `fenceOwner`, because the roll-forward activation can still hold this
         release's own rollback fence, exactly as the legacy reconcile does. */
      store.patchSync(() => {
        const revisions = store.rowRevisions();
        const records = parsed.filter((row) => {
          const current = store.get(row.k);
          if (!current) return true;
          if (JSON.stringify(current.v) === JSON.stringify(row.v)) return false;
          return (revisions.get(row.k) ?? 0) <= since;
        });
        folded = records.length;
        return { records };
      }, { fenceOwner: true });
      retireJournalFiles(root, names, new Date().toISOString());
      return { imported: false, rows: folded };
    }
    const { record } = importStateCollection(database, {
      collection,
      schemaVersion: 1,
      migrationId: "migration-provider-operations-v1",
      rows: parsed.map((row) => ({ key: row.k, value: row, controllerActive: true })),
      sourceName: path.basename(root),
      sourceSha256: names.length > 0 ? digest.digest("hex") : null,
      sourceBytes: bytes,
      gap: null,
      release: hotStateWriterRevision(path.dirname(root))?.slice(0, 12) ?? null,
    });
    retireJournalFiles(root, names, record.importedAt);
    return { imported: true, rows: parsed.length };
  });
}

/** The journal root's activation import, reported the way every other moved
    store reports it, so it joins `LEGACY_COLLECTIONS` (#1870, slice 7). */
export function importMigrationOperationJournalsAtActivation(root: string): LegacyImportOutcome {
  const { imported } = importMigrationOperationJournals(root);
  const record = readStateImport(migrationOpsDatabase(root), migrationOpsCollectionName(root))!;
  return { state: imported ? "imported" : "already-imported", record, incident: null };
}

/**
 * Write every journal back as the file a rollback release reads (§6.4).
 *
 * The root keeps its per-operation leases, so only the journals are restored:
 * each row's tombstone directory goes and its `<sha>.json` lands through a temp
 * file and a rename, all from ONE collection revision. Without this, a release
 * rolled back through the fence found a directory where every journal belonged
 * and threw EISDIR on every conversation migration it tried to resume.
 */
export function checkpointMigrationOperationJournalMirrorForDemotion(root: string): void {
  const database = migrationOpsDatabase(root);
  const collection = migrationOpsCollectionName(root);
  if (!readStateImport(database, collection)) return;
  assertStateMutationAllowed(path.dirname(root));
  ensureDurableDirectory(root);
  withFileTransactionSync(root, "conversation migration journals are busy", () => {
    const store = openMigrationOps(root);
    const revision = store.checkpointMirrorForDemotion((records) => {
      for (const row of records) {
        const journal = normalizeCodexOperationJournal(row.v);
        if (!journal) continue;
        writeJournalFileDurably(operationJournalPath(root, journal.operationId), journal);
      }
    });
    /* Evidence only; the fold-back compares row by row rather than by digest,
       because one mirror is many files. */
    recordStateImportMirror(database, collection, null, revision);
  });
}

/** One journal back as the file the rollback release knows: the tombstone goes,
    the bytes land through a temp file and a rename, and the directory entry is
    fsynced so the name survives a crash. */
function writeJournalFileDurably(file: string, journal: CodexProviderOperationJournal): void {
  const directory = path.dirname(file);
  const text = `${JSON.stringify(journal, null, 2)}\n`;
  const temp = path.join(directory, `.${path.basename(file)}.${process.pid}.${crypto.randomUUID()}.tmp`);
  const descriptor = fs.openSync(temp, "wx", 0o600);
  try {
    fs.writeFileSync(descriptor, text, "utf8");
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  try {
    try { if (fs.lstatSync(file).isDirectory()) fs.rmSync(file, { recursive: true, force: true }); }
    catch { /* nothing stands at the path */ }
    fs.renameSync(temp, file);
    fsyncDirectory(directory);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

/** One operation journal exactly as stored, for tests that used to read its
    file and now read the rows the move put in its place (#1870, slice 7). */
export function persistedCodexOperationJournal(root: string, operationId: string): CodexProviderOperationJournal | null {
  return readCodexOperationJournal(root, operationId);
}

function readCodexOperationJournal(root: string, operationId: string): CodexProviderOperationJournal | null {
  const collection = migrationOps(root, "read");
  if (!collection) {
    try { return normalizeCodexOperationJournal(JSON.parse(fs.readFileSync(operationJournalPath(root, operationId), "utf8"))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
  const row = collection.get(migrationOpKey(operationId));
  return row ? normalizeCodexOperationJournal(row.v) : null;
}

function listCodexOperationJournals(root: string): CodexProviderOperationJournal[] {
  const collection = migrationOps(root, "read");
  if (!collection) {
    return journalFileNames(root).flatMap((name) => {
      try {
        const stored = normalizeCodexOperationJournal(JSON.parse(fs.readFileSync(path.join(root, name), "utf8")));
        return stored ? [stored] : [];
      } catch { return []; }
    });
  }
  return collection.snapshot().flatMap((row) => {
    const stored = normalizeCodexOperationJournal(row.v);
    return stored ? [stored] : [];
  });
}

function operationJournalPath(root: string, operationId: string): string {
  return path.join(root, `${crypto.createHash("sha256").update(operationId).digest("hex")}.json`);
}

/** One row, one transaction. The lease around every caller already serializes
    the read-modify-write this belongs to. */
function writeCodexOperationJournal(root: string, journal: CodexProviderOperationJournal): void {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const collection = migrationOps(root, "write")!;
  const key = migrationOpKey(journal.operationId);
  collection.patchSync(() => ({ records: [{ k: key, v: journal }] }));
}

function normalizeCodexOperationJournal(value: unknown): CodexProviderOperationJournal | null {
  const journal = value as Partial<CodexProviderOperationJournal> | null;
  if (!journal || typeof journal !== "object" || journal.version !== 1
    || typeof journal.operationId !== "string" || typeof journal.sourceNativeId !== "string"
    || typeof journal.sourceRoot !== "string" || typeof journal.targetRoot !== "string"
    || typeof journal.createdAtMs !== "number" || !Number.isFinite(journal.createdAtMs)) return null;
  return {
    version: 1,
    operationId: journal.operationId,
    conversationId: typeof journal.conversationId === "string" && journal.conversationId ? journal.conversationId : null,
    sourceNativeId: journal.sourceNativeId,
    sourceRoot: journal.sourceRoot,
    targetRoot: journal.targetRoot,
    createdAtMs: journal.createdAtMs,
    forkRecoveryFloorMs: typeof journal.forkRecoveryFloorMs === "number" && Number.isFinite(journal.forkRecoveryFloorMs)
      ? journal.forkRecoveryFloorMs
      : (typeof journal.forkRequestedAtMs === "number" && Number.isFinite(journal.forkRequestedAtMs)
        ? journal.forkRequestedAtMs
        : null),
    forkRequestedAtMs: typeof journal.forkRequestedAtMs === "number" && Number.isFinite(journal.forkRequestedAtMs)
      ? journal.forkRequestedAtMs
      : null,
    fork: journal.fork && typeof journal.fork.id === "string" && typeof journal.fork.path === "string"
      ? { id: journal.fork.id, path: journal.fork.path }
      : null,
    forkSource: journal.forkSource
      && typeof journal.forkSource.size === "number" && Number.isFinite(journal.forkSource.size)
      && typeof journal.forkSource.mtimeMs === "number" && Number.isFinite(journal.forkSource.mtimeMs)
      ? { size: journal.forkSource.size, mtimeMs: journal.forkSource.mtimeMs }
      : null,
    supersededForks: Array.isArray(journal.supersededForks)
      ? journal.supersededForks.flatMap((artifact) => (
        artifact && typeof artifact === "object"
          && typeof (artifact as CodexForkArtifact).id === "string"
          && typeof (artifact as CodexForkArtifact).path === "string"
          ? [{ id: (artifact as CodexForkArtifact).id, path: (artifact as CodexForkArtifact).path }]
          : []
      ))
      : [],
  };
}

function prepareCodexOperationJournal(
  root: string,
  operationId: string,
  conversationId: string,
  sourceNativeId: string,
  sourceRoot: string,
  targetRoot: string,
): { journal: CodexProviderOperationJournal; fresh: boolean } {
  const stored = readCodexOperationJournal(root, operationId);
  if (stored) {
    if (stored.operationId !== operationId || stored.sourceNativeId !== sourceNativeId
      || stored.sourceRoot !== sourceRoot || stored.targetRoot !== targetRoot) {
      throw new Error("Codex provider operation journal does not match");
    }
    return { journal: { ...stored, conversationId: stored.conversationId ?? conversationId }, fresh: false };
  }
  const journal: CodexProviderOperationJournal = {
    version: 1,
    operationId,
    conversationId,
    sourceNativeId,
    sourceRoot,
    targetRoot,
    createdAtMs: Date.now(),
    forkRecoveryFloorMs: null,
    forkRequestedAtMs: null,
    fork: null,
    forkSource: null,
    supersededForks: [],
  };
  writeCodexOperationJournal(root, journal);
  return { journal, fresh: true };
}

/**
 * Journals of earlier attempts to move the same conversation from the same
 * source thread to the same target account.
 *
 * The logical operation is keyed on `(sourceNativeId, sourceRoot, targetRoot)`,
 * which every journal ever written already carries. `conversationId` only
 * narrows the match when BOTH sides name one: journals written before #708 have
 * no `conversationId` at all, and those are exactly the attempts whose forks are
 * already sitting on the operator's disk. Requiring it would make this guard
 * blindest where it is needed most, so a missing id matches and is backfilled in
 * place — additively, and best-effort, since recovery must not depend on it.
 */
function siblingCodexOperationJournals(root: string, journal: CodexProviderOperationJournal): CodexProviderOperationJournal[] {
  const siblings: CodexProviderOperationJournal[] = [];
  for (let stored of listCodexOperationJournals(root)) {
    if (stored.operationId === journal.operationId) continue;
    if (stored.sourceNativeId !== journal.sourceNativeId || stored.sourceRoot !== journal.sourceRoot
      || stored.targetRoot !== journal.targetRoot) continue;
    if (stored.conversationId && journal.conversationId && stored.conversationId !== journal.conversationId) continue;
    if (!stored.conversationId && journal.conversationId) {
      const backfilled = { ...stored, conversationId: journal.conversationId };
      try { writeCodexOperationJournal(root, backfilled); stored = backfilled; }
      catch { /* the match already stands; naming it durably is a courtesy */ }
    }
    siblings.push(stored);
  }
  return siblings;
}

function forkArtifactMtimeMs(pathname: string): number {
  try { return fs.statSync(pathname).mtimeMs; } catch { return 0; }
}

/** The single ambiguity rule (#708): several forks of one source mean earlier
    attempts made several, so the newest becomes this operation's fork and the
    rest are handed back to be recorded as the conversation's history. Both
    recovery paths sort identically so a retry always lands on the same fork. */
function newestForkFirst(artifacts: readonly CodexForkArtifact[]): CodexForkArtifact[] {
  return [...artifacts].sort((left, right) =>
    forkArtifactMtimeMs(right.path) - forkArtifactMtimeMs(left.path) || right.path.localeCompare(left.path));
}

/**
 * Recover the fork an earlier attempt at this same move already created.
 *
 * Journal-scoped recovery only sees the operation that wrote the journal, so
 * before issue #708 a retry that arrived under a new operation identity always
 * looked like a first attempt and forked again — one full copy of the personal
 * transcript per failure. The logical operation is the conversation, its source
 * thread and its target account, and every attempt at it left a journal saying
 * so, which is what bounds the disk scan and what makes this recovery keyed on
 * something stabler than the operation id.
 *
 * Several candidates mean earlier attempts made several. The newest becomes
 * this operation's fork and the rest are returned to be recorded as the
 * conversation's history — none of them is ever removed.
 */
function recoverPriorOperationFork(
  journalRoot: string,
  journal: CodexProviderOperationJournal,
  scan: NonNullable<ProviderDependencies["scanCodexForkArtifacts"]> = codexForkArtifacts,
): {
  fork: CodexForkArtifact | null;
  forkSource: CodexSourceIdentity | null;
  superseded: CodexForkArtifact[];
  operationIds: string[];
} {
  const siblings = siblingCodexOperationJournals(journalRoot, journal);
  if (siblings.length === 0) return { fork: null, forkSource: null, superseded: [], operationIds: [] };
  const floor = Math.min(...siblings.map((sibling) => sibling.forkRequestedAtMs ?? sibling.createdAtMs));
  const candidates = new Map<string, CodexForkArtifact>();
  /* The source identity each sibling observed before it requested its fork. Only
     a fork some journal actually claims carries one; a fork found by disk scan
     alone has no attempt vouching for when it was taken. */
  const observedSource = new Map<string, CodexSourceIdentity>();
  for (const sibling of siblings) {
    if (!sibling.fork) continue;
    candidates.set(sibling.fork.id, sibling.fork);
    if (sibling.forkSource) observedSource.set(sibling.fork.id, sibling.forkSource);
  }
  for (const artifact of scan(journal.sourceRoot, journal.sourceNativeId, floor)) candidates.set(artifact.id, artifact);
  /* A fork this operation already handed back must not come round again as the
     one it adopts — otherwise a crash between setting it aside and re-forking
     would let the next attempt pick the same stale snapshot straight back up.
     It stays recorded as continuity through the journal either way. */
  for (const artifact of journal.supersededForks) candidates.delete(artifact.id);
  const validated = newestForkFirst([...candidates.values()].flatMap((artifact) => {
    try { return [validatedCodexFork(artifact, journal.sourceNativeId, journal.sourceRoot)]; }
    catch { return []; }
  }));
  const adopted = validated[0] ?? null;
  return {
    fork: adopted,
    forkSource: adopted ? observedSource.get(adopted.id) ?? null : null,
    superseded: validated.slice(1),
    operationIds: siblings.map((sibling) => sibling.operationId),
  };
}

function validatedCodexFork(artifact: CodexForkArtifact, sourceNativeId: string, sourceRoot: string): CodexForkArtifact {
  const validated = validateHistorySource(artifact.path, sourceRoot);
  const metadata = readCodexSessionMeta(validated.sourcePath);
  if (!path.basename(validated.sourcePath).endsWith(`${artifact.id}.jsonl`)
    || metadata?.id !== artifact.id || metadata.forkedFromId !== sourceNativeId) {
    throw new HistorySecurityError("unsafe-source");
  }
  return { id: artifact.id, path: validated.sourcePath };
}

/**
 * Recover the fork this operation's own journal says it requested.
 *
 * Two candidates inside one operation's window used to be an impasse, but the
 * operation identity now survives a retry, so that impasse re-threw on every
 * attempt and parked the migration for good. It is the same situation the
 * cross-operation path already handles, and it gets the same answer: adopt the
 * newest, hand the rest back as history, remove nothing.
 */
function recoverCodexFork(
  journal: CodexProviderOperationJournal,
  scan: NonNullable<ProviderDependencies["scanCodexForkArtifacts"]> = codexForkArtifacts,
): { fork: CodexForkArtifact | null; forkSource: CodexSourceIdentity | null; superseded: CodexForkArtifact[] } {
  if (journal.fork) {
    return {
      fork: validatedCodexFork(journal.fork, journal.sourceNativeId, journal.sourceRoot),
      forkSource: journal.forkSource,
      superseded: [],
    };
  }
  const recoveryFloor = journal.forkRecoveryFloorMs ?? journal.forkRequestedAtMs;
  if (recoveryFloor === null) return { fork: null, forkSource: null, superseded: [] };
  const setAside = new Set(journal.supersededForks.map((artifact) => artifact.id));
  const candidates = newestForkFirst(scan(journal.sourceRoot, journal.sourceNativeId, recoveryFloor)
    .filter((candidate) => !setAside.has(candidate.id))
    .flatMap((candidate) => {
      try { return [validatedCodexFork(candidate, journal.sourceNativeId, journal.sourceRoot)]; }
      catch { return []; }
    }));
  /* This operation requested the fork itself, so the identity it recorded before
     asking describes whichever artifact that request produced. */
  return { fork: candidates[0] ?? null, forkSource: journal.forkSource, superseded: candidates.slice(1) };
}

export type CodexForkRetryAuthorization = "not-needed" | "recovery-ready" | "reauthorized";

/**
 * Converts an explicit operator retry into one new fork attempt when recovery
 * found no artifact for the prior unknown outcome. Automatic controller ticks
 * never call this seam, so an app-server timeout cannot become a fork loop.
 *
 * The recovery floor remains anchored to the first uncertain request. A late
 * artifact visible before the operation adopts a fork is therefore recovered;
 * ambiguity keeps the newest and records every other validated candidate as
 * continuity.
 */
export async function authorizeCodexForkRetry(
  operationId: string,
  conversationId: string,
  journalRoot = statePath("migration-provider-operations"),
  scan: NonNullable<ProviderDependencies["scanCodexForkArtifacts"]> = codexForkArtifacts,
): Promise<CodexForkRetryAuthorization> {
  const initial = readCodexOperationJournal(journalRoot, operationId);
  if (!initial) return "not-needed";
  if (initial.operationId !== operationId
    || (initial.conversationId && initial.conversationId !== conversationId)) {
    throw new Error("Codex provider operation journal does not match");
  }
  return withCodexOperationLease(journalRoot, `move:${initial.sourceNativeId}`, async (assertLeaseOwned) => {
    const journal = readCodexOperationJournal(journalRoot, operationId);
    if (!journal || journal.operationId !== operationId
      || (journal.conversationId && journal.conversationId !== conversationId)) {
      throw new Error("Codex provider operation journal does not match");
    }
    if (journal.fork || journal.forkRequestedAtMs === null) return "not-needed";
    const recovered = recoverCodexFork(journal, scan);
    if (recovered.fork) return "recovery-ready";
    journal.forkRequestedAtMs = null;
    assertLeaseOwned();
    writeCodexOperationJournal(journalRoot, journal);
    return "reauthorized";
  });
}

function claudePaneFromHost(receipt: ProviderReceipt): { paneId: string; panePid: number } {
  if (receipt.host.kind !== "claude-stream") throw new Error("successor Claude host identity is invalid");
  const matched = /^(%[0-9]+):([1-9][0-9]*)$/.exec(receipt.host.identity);
  if (!matched) throw new Error("successor Claude host identity is invalid");
  return { paneId: matched[1]!, panePid: Number(matched[2]) };
}

function claudeTmuxHostFromReceipt(receipt: ProviderReceipt): TmuxHostEvidence {
  const expected = claudePaneFromHost(receipt);
  const host = receipt.host.tmuxHost;
  if (!host || host.kind !== "tmux" || host.paneId !== expected.paneId || host.panePid.pid !== expected.panePid) {
    throw new Error("successor Claude host identity is invalid");
  }
  return host;
}

async function assertClaudeTranscript(receipt: ProviderReceipt, target: AccountContext): Promise<void> {
  if (!receipt.path.startsWith(target.transcriptRoot + path.sep)) throw new Error("target Claude history is outside its registered root");
  if (path.basename(receipt.path, ".jsonl") !== receipt.nativeId) throw new Error("target Claude transcript identity does not match");
  if (!fs.existsSync(receipt.path)) throw new Error("target Claude successor transcript is not durable");
  const history = await hashValidatedHistoryAsync(receipt.path, target.transcriptRoot);
  if (history.size === 0) throw new Error("target Claude successor transcript is not durable");
  const stream = fs.createReadStream(receipt.path, { encoding: "utf8" });
  const records = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of records) {
      try {
        const value = JSON.parse(line) as { sessionId?: unknown; session_id?: unknown };
        if (value.sessionId === receipt.nativeId || value.session_id === receipt.nativeId) return;
      } catch { /* A metadata or incomplete record carries no session proof. */ }
    }
  } finally { records.close(); stream.destroy(); }
  throw new Error("target Claude transcript session identity does not match");
}

function ownsCompletedClaudeBrokerTransition(
  registry: AgentRegistry,
  receipt: ProviderReceipt,
  target: AccountContext,
): boolean {
  const key = sessionKey("claude", receipt.nativeId);
  if (!key) return false;
  const entry = registry.readOnlySnapshot().entries[sessionKeyId(key)];
  return entry?.structuredHostOperationId === receipt.operationId
    && entry.artifactPath === receipt.path
    && entry.accountId === target.accountId
    && entry.structuredHost?.kind === "claude-broker"
    && entry.structuredHost.endpoint !== "stdio:pending"
    && entry.structuredHost.protocolVersion !== null;
}

export class RegisteredSuccessorProvider implements SuccessorProviderPort {
  private readonly publishedHosts = new Map<string, {
    admitted: boolean;
    nativeId: string;
    path: string;
    cleanup: () => Promise<void>;
  }>();
  private readonly publishingHosts = new Map<string, Promise<void>>();

  constructor(private readonly dependencies: ProviderDependencies = defaultDependencies) {}

  async create(input: Parameters<SuccessorProviderPort["create"]>[0]): Promise<ProviderReceipt> {
    if (input.engine === "codex") {
      assertCodexLaunchProfile(input.source.launchProfile);
      codexResumeReviewer(input.source.launchProfile);
    }
    const target = this.dependencies.accounts.resolveSpawn(input.engine, input.targetAccountId);
    const source = assertRegisteredRoots(this.dependencies.accounts.resolveTranscriptOwner(input.engine, input.source.path), target, input.source.path);
    const assertCurrent = () => {
      input.assertCurrent?.();
      const currentSource = this.dependencies.accounts.resolveTranscriptOwner(input.engine, input.source.path);
      const currentTarget = this.dependencies.accounts.resolveSpawn(input.engine, input.targetAccountId);
      if (!currentSource || currentSource.accountId !== source.accountId || currentSource.home !== source.home
        || currentSource.transcriptRoot !== source.transcriptRoot || currentTarget.accountId !== target.accountId
        || currentTarget.home !== target.home || currentTarget.transcriptRoot !== target.transcriptRoot) {
        throw new HistorySecurityError("unsafe-source");
      }
    };
    if (input.engine === "codex") {
      await preflightCodexSource(input.source, this.dependencies.accounts, assertCurrent);
      assertCurrent();
    }
    await validateMigrationTargetRoot(target, true);
    if (input.engine === "codex") assertCurrent();
    return input.engine === "codex"
      ? this.createCodex(input.operationId, input.conversationId, input.source.id, input.source.path, input.source.launchProfile, source, target, input.recordContinuityPath, assertCurrent)
      : this.createClaude(input.operationId, input.conversationId, input.source.path, input.source.launchProfile, source, target, input.recordContinuityPath);
  }

  async verify(receipt: ProviderReceipt, input: Parameters<SuccessorProviderPort["verify"]>[1]): Promise<void> {
    input.assertCurrent?.();
    if (input.engine === "codex") {
      assertCodexLaunchProfile(input.launchProfile);
      codexResumeReviewer(input.launchProfile);
    }
    const target = this.dependencies.accounts.resolveSpawn(input.engine, input.targetAccountId);
    await validateMigrationTargetRoot(target, true);
    input.assertCurrent?.();
    if (input.engine === "claude") {
      const status = await this.dependencies.claudeStatus(target.home);
      if (status.indeterminate) throw new SuccessorPendingError("target account authentication check is still pending");
      if (!status.loggedIn) throw new MigrationTargetUnavailableError("not-authenticated", "target Claude account is not authenticated");
      await assertClaudeTranscript(receipt, target);
      /* A viewer-written fork had no launch to outlive: the durable transcript
         is its verification, and the broker host is published from it next. */
      if (receipt.host.kind === "claude-fork") return;
      const host = claudeTmuxHostFromReceipt(receipt);
      const registry = this.dependencies.registry ?? agentRegistry();
      const tmuxLive = host.windowName === "claude-migration-successor"
        && await this.dependencies.verifyClaudeHost?.(host);
      if (!tmuxLive && !ownsCompletedClaudeBrokerTransition(registry, receipt, target)) {
        throw new Error("target Claude successor host is not live and canonical");
      }
      return;
    }
    const client = await this.dependencies.startCodex(target.home, input.assertCurrent);
    try {
      input.assertCurrent?.();
      const account = await client.readAccount();
      input.assertCurrent?.();
      // Authenticated ChatGPT responses carry requiresOpenaiAuth=true because
      // the field describes the active provider's credential requirement.
      if (!account.account) throw new MigrationTargetUnavailableError("not-authenticated", "target Codex account is not authenticated");
      const thread = await client.readThread(receipt.nativeId);
      input.assertCurrent?.();
      if (thread.id !== receipt.nativeId) throw new Error("target Codex thread identity does not match");
    } finally { client.close(); }
  }

  async publishHost(
    receipt: ProviderReceipt,
    input: Parameters<NonNullable<SuccessorProviderPort["publishHost"]>>[1],
  ): Promise<void> {
    if (input.ownsOperation && !await input.ownsOperation()) return;
    input.assertCurrent?.();
    if (input.engine === "codex") {
      assertCodexLaunchProfile(input.launchProfile);
      codexResumeReviewer(input.launchProfile);
    }
    const injectedPublisher = input.engine === "codex"
      ? this.dependencies.publishCodexHost
      : this.dependencies.publishClaudeHost;
    if (!injectedPublisher && !structuredHostsEnabled()) return;
    const pending = this.publishingHosts.get(receipt.operationId);
    if (pending) {
      await pending;
      input.assertCurrent?.();
      const published = this.publishedHosts.get(receipt.operationId);
      if (!published?.admitted || published.nativeId !== receipt.nativeId || published.path !== receipt.path) {
        throw new Error("successor host publication conflicts");
      }
      return;
    }
    const existing = this.publishedHosts.get(receipt.operationId);
    if (existing) {
      if (existing.nativeId !== receipt.nativeId || existing.path !== receipt.path) {
        throw new Error("successor host publication conflicts");
      }
      if (!existing.admitted) throw new Error("successor host publication cleanup is pending");
      return;
    }
    const publication = (async () => {
      const target = this.dependencies.accounts.resolveSpawn(input.engine, input.targetAccountId);
      const registry = this.dependencies.registry ?? agentRegistry();
      const conversation = input.conversationId
        ? registry.conversation(input.conversationId as ViewerConversationId)
        : null;
      const memoryRole = conversation?.agentRole === "orchestrator" || conversation?.agentRole === "maintainer" || conversation?.agentRole === "legatus"
        ? conversation.agentRole
        : null;
      const seatMembership = conversation
        ? registry.readOnlySnapshot().memberships[conversation.id]?.find(row => row.kind === "orchestrator" && row.role === memoryRole)
        : null;
      const seatProject = seatMembership?.containerId ?? null;
      const memoryProject = seatProject ?? conversation?.projectOwnership?.project ?? input.launchProfile.project;
      const profile = roleMemoryProfileForIdentity(
        input.launchProfile,
        memoryRole,
        memoryProject,
        Boolean(seatMembership && seatMembership.containerId === memoryProject),
        storedOperatorRoot(conversation, conversation ? registry.readOnlySnapshot().memberships[conversation.id] : undefined),
      ) ?? input.launchProfile;
      const publicationInput = {
        receipt,
        target,
        profile,
        registry,
        ownsOperation: input.ownsOperation,
        assertCurrent: input.assertCurrent,
        conversationId: input.conversationId,
      };
      let cleanup: () => Promise<void>;
      if (input.engine === "codex") {
        cleanup = await (injectedPublisher ?? publishCodexSuccessorHost)(publicationInput);
      } else if (injectedPublisher) {
        cleanup = await injectedPublisher(publicationInput);
      } else {
        cleanup = await publishClaudeSuccessorHost({
          ...publicationInput,
          cancelClaude: this.dependencies.cancelClaude ?? defaultDependencies.cancelClaude!,
        });
      }
      // Retain the exact attempt's resource before yielding. A refused check or
      // failed cleanup must leave this handle available to coordinator cleanup.
      const acquired = {
        admitted: false,
        nativeId: receipt.nativeId,
        path: receipt.path,
        cleanup,
      };
      this.publishedHosts.set(receipt.operationId, acquired);
      let owned: boolean;
      try {
        owned = !input.ownsOperation || await input.ownsOperation();
        input.assertCurrent?.();
      } catch (error) {
        try { await this.cleanup(receipt); }
        catch (cleanupError) {
          throw new AggregateError([error, cleanupError], "successor publication refused and cleanup failed", { cause: error });
        }
        throw error;
      }
      if (!owned) { await this.cleanup(receipt); return; }
      acquired.admitted = true;
    })();
    this.publishingHosts.set(receipt.operationId, publication);
    try {
      await publication;
      input.assertCurrent?.();
    } finally {
      if (this.publishingHosts.get(receipt.operationId) === publication) {
        this.publishingHosts.delete(receipt.operationId);
      }
    }
  }

  async cleanup(receipt: ProviderReceipt): Promise<void> {
    const published = this.publishedHosts.get(receipt.operationId);
    if (published && published.nativeId === receipt.nativeId && published.path === receipt.path) {
      await published.cleanup();
      this.publishedHosts.delete(receipt.operationId);
    } else {
      await this.cleanupRecoveredHost(receipt);
    }
    /* Whichever instance releases the host, the identity staged for this
       operation goes with it: an instance that found the host already held
       staged nothing itself, and its release closure knows nothing of it. */
    (await (this.dependencies.registry ?? agentRegistry()).deliveryWriteOrBusy({ label: "registry.discardSpawnCapabilityForOperation" }, (this.dependencies.registry ?? agentRegistry()).discardSpawnCapabilityForOperation.bind((this.dependencies.registry ?? agentRegistry()), receipt.operationId)));
  }

  private async cleanupRecoveredHost(receipt: ProviderReceipt): Promise<void> {
    const key = receipt.host.kind === "codex-app-server"
      ? sessionKey("codex", receipt.nativeId)
      : receipt.host.kind === "claude-stream" || receipt.host.kind === "claude-fork"
        ? sessionKey("claude", receipt.nativeId)
        : null;
    if (key && await releaseStructuredDeliveryHost(key)) return;
    if (receipt.host.kind !== "claude-stream") return;
    const host = claudeTmuxHostFromReceipt(receipt);
    const cancelled = await this.dependencies.cancelClaude?.(host);
    if (!cleanupConfirmed(cancelled)) throw new Error("successor Claude host cleanup is still pending");
  }

  private async createClaude(
    operationId: string,
    conversationId: Parameters<SuccessorProviderPort["create"]>[0]["conversationId"],
    sourcePath: string,
    profile: LaunchProfile,
    source: AccountContext,
    target: AccountContext,
    recordContinuityPath: (pathname: string) => void | Promise<void>,
  ): Promise<ProviderReceipt> {
    const journalRoot = this.dependencies.claudeJournalRoot ?? statePath("migration-provider-claude-operations");
    void conversationId;
    return withCodexOperationLease(journalRoot, operationId, (assertLeaseOwned) => this.createClaudeLocked(
      operationId,
      sourcePath,
      profile,
      source,
      target,
      recordContinuityPath,
      assertLeaseOwned,
    ));
  }

  private async createClaudeLocked(
    operationId: string,
    sourcePath: string,
    profile: LaunchProfile,
    source: AccountContext,
    target: AccountContext,
    recordContinuityPath: (pathname: string) => void | Promise<void>,
    assertLeaseOwned: () => void,
  ): Promise<ProviderReceipt> {
    const status = await this.dependencies.claudeStatus(target.home);
    if (status.indeterminate) throw new SuccessorPendingError("target account authentication check is still pending");
    if (!status.loggedIn) throw new MigrationTargetUnavailableError("not-authenticated", "target Claude account is not authenticated");
    const history = await hashValidatedHistoryAsync(sourcePath, source.transcriptRoot);
    const nativeId = candidateUuid(operationId);
    const successorPath = claudeTranscriptPath(profile.cwd || resumeCwd(sourcePath), nativeId, target.transcriptRoot);
    assertLeaseOwned();
    /* The continuity record precedes the file on purpose: from the moment the
       fork exists the scanner must already know which conversation owns it, so
       no tick can seat it as a lookalike of its own (issue #889). */
    await recordContinuityPath(successorPath);
    /* The CLI's own `--fork-session` needs a prompt to write anything, and a
       successor has no prompt to give — the operator's message is held for
       after the commit. The viewer writes the fork itself and the broker host
       resumes it under the target account (issue #889). */
    await forkClaudeHistoryAsync({
      sourcePath,
      sourceRoot: source.transcriptRoot,
      targetRoot: target.transcriptRoot,
      destination: successorPath,
      sourceSessionId: path.basename(sourcePath, ".jsonl"),
      sessionId: nativeId,
      operationId,
    });
    assertLeaseOwned();
    this.dependencies.afterClaudeForked?.();
    return {
      operationId,
      nativeId,
      path: successorPath,
      continuityPaths: [successorPath],
      historyHash: history.hash,
      host: { kind: "claude-fork", identity: nativeId, epoch: 1, verifiedAt: this.dependencies.now() },
    };
  }

  private async createCodex(
    operationId: string,
    conversationId: string,
    sourceNativeId: string,
    sourcePath: string,
    profile: LaunchProfile,
    source: AccountContext,
    target: AccountContext,
    recordContinuityPath: (pathname: string) => void | Promise<void>,
    assertCurrent: () => void,
  ): Promise<ProviderReceipt> {
    const journalRoot = this.dependencies.journalRoot ?? statePath("migration-provider-operations");
    return withCodexOperationLease(journalRoot, `move:${sourceNativeId}`, (assertLeaseOwned) => this.createCodexLocked(
      operationId,
      conversationId,
      sourceNativeId,
      sourcePath,
      profile,
      source,
      target,
      recordContinuityPath,
      journalRoot,
      () => { assertCurrent(); assertLeaseOwned(); },
    ));
  }

  private async createCodexLocked(
    operationId: string,
    conversationId: string,
    sourceNativeId: string,
    sourcePath: string,
    profile: LaunchProfile,
    source: AccountContext,
    target: AccountContext,
    recordContinuityPath: (pathname: string) => void | Promise<void>,
    journalRoot: string,
    assertLeaseOwned: () => void,
  ): Promise<ProviderReceipt> {
    assertLeaseOwned();
    // The metadata fork and target validation resume also construct threads.
    // Legacy profiles recover the launch class from the durable conversation.
    const skillsOptions = () => profile.omitSkillsInstructions === true || sessionOriginFor(
      (this.dependencies.registry ?? agentRegistry()).conversation(conversationId as ViewerConversationId) ?? {},
    ) === "delegated" ? { omitSkillsInstructions: true } : {};
    const prepared = prepareCodexOperationJournal(
      journalRoot,
      operationId,
      conversationId,
      sourceNativeId,
      fs.realpathSync(source.transcriptRoot),
      fs.realpathSync(target.transcriptRoot),
    );
    const journal = prepared.journal;
    /* Before requesting a fork of our own, adopt whatever an earlier attempt at
       this same move already produced (#708) — whether it was this operation
       retrying or an operation that has since been replaced. Nothing is deleted:
       the forks this operation does not take over are recorded as the
       conversation's history. */
    let priorOperationIds: string[] = [];
    let fork: CodexForkArtifact | null = null;
    let forkSource: CodexSourceIdentity | null = null;
    let recoveredSuperseded: CodexForkArtifact[] = [];
    if (!prepared.fresh) {
      const recovered = recoverCodexFork(journal, this.dependencies.scanCodexForkArtifacts);
      fork = recovered.fork;
      forkSource = recovered.forkSource;
      recoveredSuperseded = recovered.superseded;
    }
    if (!fork && journal.forkRequestedAtMs === null) {
      const prior = recoverPriorOperationFork(journalRoot, journal, this.dependencies.scanCodexForkArtifacts);
      fork = prior.fork;
      forkSource = prior.forkSource;
      recoveredSuperseded = prior.superseded;
      if (fork) priorOperationIds = prior.operationIds;
    }
    /* A fork is a snapshot, and the source keeps advancing while a
       `failed-recoverable` migration is parked (#708 follow-up). Adopting a fork
       the source has since moved past would seat the successor on an older
       point in time and silently drop every turn added since. Re-fork instead —
       and hand the stale fork back as continuity, because it is history the
       operator may still want and nothing here ever deletes an artifact. */
    let refork = false;
    if (fork && codexForkIsStale(codexSourceIdentity(sourcePath), forkSource)) {
      journal.supersededForks = mergeForkRecords(journal.supersededForks, [fork], recoveredSuperseded);
      journal.fork = null;
      journal.forkSource = null;
      journal.forkRequestedAtMs = null;
      assertLeaseOwned();
      writeCodexOperationJournal(journalRoot, journal);
      fork = null;
      forkSource = null;
      recoveredSuperseded = [];
      priorOperationIds = [];
      refork = true;
    }
    if (fork && (!journal.fork || recoveredSuperseded.length > 0)) {
      journal.fork = fork;
      journal.forkSource = forkSource;
      journal.supersededForks = mergeForkRecords(journal.supersededForks, recoveredSuperseded);
      assertLeaseOwned();
      writeCodexOperationJournal(journalRoot, journal);
    }
    if (!fork && !refork && !prepared.fresh && journal.forkRequestedAtMs !== null) throw new CodexForkOutcomeUnknownError();
    if (!fork) {
      assertLeaseOwned();
      const sourceClient = await this.dependencies.startCodex(source.home, assertLeaseOwned);
      let created: Awaited<ReturnType<CodexAppServerClient["forkThread"]>>;
      try {
        assertLeaseOwned();
        const account = await sourceClient.readAccount();
        assertLeaseOwned();
        if (!account.account) throw new Error("source Codex account is not authenticated");
        journal.forkRequestedAtMs = Date.now();
        journal.forkRecoveryFloorMs ??= journal.forkRequestedAtMs;
        /* Observed before the request, so it names the state the fork copies.
           Reading it afterwards would count a turn that landed in between as
           already forked, which is the loss this whole check exists to stop. */
        journal.forkSource = codexSourceIdentity(sourcePath);
        assertLeaseOwned();
        writeCodexOperationJournal(journalRoot, journal);
        try {
          created = await sourceClient.forkThread(sourceNativeId, skillsOptions());
        } catch (error) {
          const uncertain = error instanceof CodexAppServerError && error.outcome === "unknown";
          if (uncertain) throw new CodexForkOutcomeUnknownError(error.message);
          journal.forkRequestedAtMs = null;
          journal.forkSource = null;
          assertLeaseOwned();
          writeCodexOperationJournal(journalRoot, journal);
          throw error;
        }
        this.dependencies.afterCodexForkReturned?.();
      } finally { sourceClient.close(); }
      const reportedSourceFork = created.path ?? findCodexRollout(source.transcriptRoot, created.id);
      fork = validatedCodexFork({ id: created.id, path: reportedSourceFork }, sourceNativeId, source.transcriptRoot);
      journal.fork = fork;
      assertLeaseOwned();
      writeCodexOperationJournal(journalRoot, journal);
      this.dependencies.afterCodexForkCreated?.();
    }
    const adopted = fork;
    /* Every fork this operation set aside stays named as the conversation's
       continuity, replay after replay. One the operator has since removed by
       hand simply stops validating and drops out; nothing here removes it. */
    const supersededForks = mergeForkRecords(journal.supersededForks, recoveredSuperseded)
      .filter((artifact) => artifact.id !== adopted.id)
      .flatMap((artifact) => {
        try { return [validatedCodexFork(artifact, sourceNativeId, source.transcriptRoot)]; }
        catch { return []; }
      });
    const sourceFork = adopted.path;
    assertLeaseOwned();
    await recordContinuityPath(sourceFork);
    assertLeaseOwned();
    for (const superseded of supersededForks) {
      await recordContinuityPath(superseded.path);
      assertLeaseOwned();
    }
    /* Every paginated ancestor must exist in the target account. A second
       account migration has a parent that is itself a fork; copying only
       that parent leaves its earlier turns unreadable. Read each next link
       from the validated copy and publish the whole chain before resume. */
    const stagedLineage: string[] = [];
    const lineageIds = new Set<string>([adopted.id]);
    let ancestor: { id: string; path: string } | null = { id: sourceNativeId, path: sourcePath };
    while (ancestor) {
      if (lineageIds.has(ancestor.id) || lineageIds.size > 128) throw new HistorySecurityError("unsafe-source");
      lineageIds.add(ancestor.id);
      assertLeaseOwned();
      const staged = await safeCopyHistoryAsync({
        sourcePath: ancestor.path,
        sourceRoot: source.transcriptRoot,
        targetRoot: target.transcriptRoot,
        destinationRelative: path.relative(source.transcriptRoot, ancestor.path),
        operationId: codexLineageCopyOperationId(journal.sourceRoot, journal.targetRoot, ancestor.id),
        replaceOwnedDestination: true,
        assertCurrent: assertLeaseOwned,
      });
      const metadata = readCodexSessionMeta(staged.path);
      assertLeaseOwned();
      if (metadata?.id !== ancestor.id) throw new HistorySecurityError("unsafe-source");
      stagedLineage.push(staged.path);
      await recordContinuityPath(staged.path);
      assertLeaseOwned();
      ancestor = metadata.forkedFromId ? {
        id: metadata.forkedFromId,
        path: await findCodexLineageRollout(source.transcriptRoot, metadata.forkedFromId),
      } : null;
    }
    const relative = path.relative(source.transcriptRoot, sourceFork);
    assertLeaseOwned();
    const copied = await safeCopyHistoryAsync({
      sourcePath: sourceFork,
      sourceRoot: source.transcriptRoot,
      targetRoot: target.transcriptRoot,
      destinationRelative: relative,
      operationId,
      priorOperationIds,
      afterDestinationPublished: this.dependencies.afterCodexCopyPublished,
      assertCurrent: assertLeaseOwned,
    });
    assertLeaseOwned();
    await recordContinuityPath(copied.path);
    assertLeaseOwned();
    const targetClient = await this.dependencies.startCodex(target.home, assertLeaseOwned);
    try {
      assertLeaseOwned();
      const account = await targetClient.readAccount();
      if (!account.account) throw new MigrationTargetUnavailableError("not-authenticated", "target Codex account is not authenticated");
      assertLeaseOwned();
      // Even the short-lived metadata client must not inherit target defaults.
      const approvalPolicy = profile.permissionMode ?? "never";
      const sandbox = profile.agentMemoryRoleParams?.mode === "disk" ? "read-only"
        : launchProfileCodexSandbox(profile) ?? "danger-full-access";
      const approvalsReviewer = codexResumeReviewer(profile);
      const resumed = await targetClient.resumeThread(fork.id, {
        ...skillsOptions(),
        path: copied.path,
        cwd: profile.cwd,
        model: profile.model,
        effort: profile.effort,
        fast: profile.fast,
        ...(profile.serviceTier ? { serviceTier: profile.serviceTier } : {}),
        approvalPolicy,
        sandbox,
        approvalsReviewer,
        verifyAccess: response => assertResumedCodexAccess({
          cwd: profile.cwd, sandbox, approvalPolicy, approvalsReviewer: approvalsReviewer ?? null, cleaner: false,
        }, response),
        assertCurrent: assertLeaseOwned,
      });
      assertLeaseOwned();
      if (resumed.id !== fork.id) throw new Error("target Codex resume returned another thread");
      if (profile.title) await targetClient.setThreadName(fork.id, profile.title);
      assertLeaseOwned();
      if (profile.goal?.objective) await targetClient.setThreadGoal(fork.id, profile.goal.objective, profile.goal.status);
      assertLeaseOwned();
      const verified = await targetClient.readThread(fork.id);
      assertLeaseOwned();
      if (verified.id !== fork.id) throw new Error("target Codex history verification failed");
    } finally { targetClient.close(); }
    return {
      operationId,
      nativeId: fork.id,
      path: copied.path,
      continuityPaths: [sourceFork, ...stagedLineage, copied.path],
      historyHash: copied.hash,
      host: { kind: "codex-app-server", identity: fork.id, epoch: 1, verifiedAt: this.dependencies.now() },
    };
  }
}
