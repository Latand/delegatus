import { conversationWorker } from "@/lib/state/workerIdentity";
import { assertWorkerCurrent, recoverWorker, releaseRetiredSuccessor, releaseUnclaimedWorker, WorkerRecoveryHeld } from "@/lib/runtime/workerCustody";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import type { AgentEngine } from "@/lib/agent/cli";
import crypto from "node:crypto";
import fs from "node:fs";

import { accountManager } from "@/lib/accounts/manager";
import { listClaudeAccounts } from "@/lib/accounts/claude";
import { listCodexAccounts } from "@/lib/accounts/codex";
import {
  agentRegistry,
  conversationRegistryEntries,
  registryReceiptsForConversation,
  isRegistryWriterBusyError,
  RegistryWriterBusyError,
  type AgentRegistry,
  type ConversationObservation,
  type MigrationScope,
  type RegistryConversation,
  type RegistryFile,
  resolveConversationAlias,
} from "@/lib/agent/registry";
import { registryHasLookupIndex, registryRowKeys, registryRowsMatching } from "@/lib/agent/sqliteRegistryStore";
import { sessionKeyId } from "@/lib/agent/sessionKey";
import { headCwd, headSessionStartedAt } from "@/lib/agent/transcript";
import {
  boardFor,
  remapBoardPaths as remapDurableBoardPaths,
  transferBoardPathPlacements as transferDurableBoardPathPlacements,
} from "@/lib/board/store";
import { forEachCooperatively, yieldToRuntime } from "@/lib/cooperative";
import { tryConversationActuation, type ActuationLease } from "@/lib/deliveryActuation";
import type { DeliveryWaitReason } from "@/lib/runtime/deliveryWaitReason";
import { procBackend } from "@/lib/proc";
import { listFiles } from "@/lib/scanner";
import { recordTranscriptComposerRelease, transcriptTurnResult, type TranscriptTurnResult } from "@/lib/scanner/activity";
import { nativeCodexForkSourceThreadId } from "@/lib/scanner/codexNative";
import { INVENTORY_PAGE_SIZE, inventoryCatalogPages, inventoryCatalogRows } from "@/lib/scanner/inventoryCatalog";
import { writingHolders } from "@/lib/scanner/process";
import type { FileEntry } from "@/lib/types";
import { durableSemanticTitle } from "@/lib/title";
import type { BoardProjectStateV1 } from "@/lib/view/types";
import { isStructuredDeliveryControllerUnavailable } from "@/lib/runtime/structuredDeliveryController";
import { ownedDeliveryProgressStore } from "@/lib/runtime/deliveryProgress";
import { operatorResumeDeadline, protectedOrphanWorking, resumingHere, SEND_LOST_REASON, SEND_SETTLEMENT_WINDOW_MS } from "@/lib/runtime/sendSettlement";

export { INVENTORY_PAGE_SIZE } from "@/lib/scanner/inventoryCatalog";
// SQLite delivery writers probe every 5 ms. An immediate yield alone can
// reacquire the writer before a waiting process gets to retry.
const INVENTORY_WRITER_GAP_MS = 6;

import { ADVANCEMENT_LEASE_MS, HELD_DRAIN_PASS_BUDGET_MS, requestAccountMigrationTick } from "./controllerSignal";
import { conversationProjectKey } from "@/lib/accounts/conversationProject";
import { migrationLane, startMigrationLane, withAdvancementPermit } from "./lanes";
import { reconciliationCursor } from "./reconcileCursor";
import {
  emptyLaunchProfile,
  migrationSuccessorLaunchProfile,
  sameGenerationHostEvidence,
  sameProviderReceiptOutcome,
  type HistoryCopyPort,
  type HeldDelivery,
  type MigrationEngine,
  type MigrationIntent,
  type MigrationOrigin,
  type ProviderReceipt,
  type SuccessorProviderPort,
  type TurnState,
  type ViewerConversationId,
} from "./contracts";
import { captureCodexSourceAuthority, CodexForkOutcomeUnknownError, RegisteredSuccessorProvider, SourceOwnershipChangedError, SuccessorPendingError } from "./provider";
import { MigrationTargetUnavailableError, safeProviderDiagnostic, sanitizeProviderError } from "./safeHistoryCopy";
import { AUTO_BALANCE_COOLDOWN_MS } from "./quotaPolicy";
import { MIGRATION_DELIVERY_CANCELLATION_PREFIX } from "./intentLiveness";

export interface MigrationPreview {
  targetId: string;
  targetLabel: string;
  counts: { total: number; idle: number; busy: number; deferred: number; alreadyTarget: number };
  previewRevision: number;
}

/** A delivery that never reached dispatch, returned to the queue with the
    reason it could not go (#1974). */
export interface HeldDeliveryDeferral {
  outcome: "held";
  cause: string;
  /** Waiting for an orphaned host's stop, whose grace and refused-stop hold
      bound it: the attempt claimed for this pass is given back. */
  orphanStop?: true;
  waitReason?: DeliveryWaitReason;
}

/** A payload the host cannot take, refused before any command (Note 2). */
export interface HeldDeliveryRejection {
  outcome: "rejected";
  cause: string;
}

export type HeldDeliveryAttemptOutcome = "delivered" | "failed" | "delivery-uncertain" | "held" | HeldDeliveryDeferral | HeldDeliveryRejection;

export interface HeldDeliveryPort {
  /* `lease` is the drain's hold on the conversation's actuation section: a delivery that must claim again inside it
     passes the lease on rather than waiting for a section it already holds. */
  deliver(input: { delivery: HeldDelivery; path: string; clientMessageId: string; lease?: ActuationLease; onJournalAdmission?: () => void }): Promise<HeldDeliveryAttemptOutcome>;
  reconcileUncertain?(input: { delivery: HeldDelivery; path: string; clientMessageId: string; onJournalAdmission?: () => void }): Promise<HeldDeliveryAttemptOutcome>;
  /** Records a wait the drain decided itself on the send's progress record. An
      observer's note leaves the acting operation's record alone. */
  wait?(input: { delivery: HeldDelivery; registry: AgentRegistry; reason: DeliveryWaitReason; detail?: string | null; observer?: boolean }): void;
  /** Whether this process claims and acts on a held send at all. One that
      cannot record the waits of its attempt (the inventory sidecar, which owns
      no progress store) claims nothing and leaves the send to the Viewer's
      pass (docs/design/delivery-progress-and-drain.md, P9). */
  actuates?(): boolean;
}

export interface DrainHeldDeliveriesOptions {
  now?: () => number;
  orphanedDeliveryReason?: (item: HeldDelivery) => string;
}

/** One registry write the coordinator makes, waited for off the event loop
    and correlated with the operation it is made for (rule c). Null when the
    lock stayed held: nothing was written. */
async function offLoop<T>(
  registry: AgentRegistry,
  label: string,
  operationId: string | null,
  write: () => T,
): Promise<{ value: T } | null> {
  const written = await registry.deliveryWrite({ label, operationId }, write);
  return written.acquired ? { value: written.value } : null;
}

/** {@link offLoop} for a step that cannot continue without its write. */
function offLoopOrBusy<T>(registry: AgentRegistry, label: string, operationId: string | null, write: () => T): Promise<T> {
  return registry.deliveryWriteOrBusy({ label, operationId }, write);
}

/**
 * The bound on a message that keeps failing before dispatch (#1866, #1974).
 *
 * The same window a receipt read uses to end an accepted send, measured from
 * the send's acceptance, because each requeue restamps `assignedAt`. Past it
 * the reservation is failed with the last cause and the `lost` disposition:
 * nothing ever dispatched it, and the reservation this writes is the fence the
 * delivery queue reads, so it cannot arrive afterwards and may be sent again.
 */
function unactuatedFailure(delivery: HeldDelivery, cause: string, now: number, resumeDeadline: number | null): string | null {
  const acceptedAt = Date.parse(delivery.createdAt);
  const windowMs = resumeDeadline === null ? SEND_SETTLEMENT_WINDOW_MS : resumeDeadline - acceptedAt;
  if (Number.isFinite(acceptedAt) && now - acceptedAt < windowMs) return null;
  return `not delivered in ${Math.round(windowMs / 60_000)} min: ${cause}`;
}

function engineOf(entry: FileEntry): MigrationEngine | null {
  return entry.engine === "claude" || entry.engine === "codex" ? entry.engine : null;
}

/** A current pane usage wall (issue #97): the scanner only sets `rateLimit`
    from a live banner (historical prose is filtered per #56), which means the
    engine has surrendered the turn — the transcript will not advance before
    the reset, so for migration purposes the composer is effectively free. */
function currentPaneWall(entry: FileEntry): boolean {
  return entry.rateLimit != null;
}

/** A complete open turn can outlive its agent process when Codex or Claude
    exits before appending the terminal lifecycle record. After the scanner's
    three-minute stalled threshold, absent process and host evidence makes the
    composer safe to resume through a successor. */
function deadStalledTurn(
  entry: FileEntry,
  existing: RegistryConversation | null,
  hasActiveRegisteredHost: boolean,
  hasTerminalRegisteredHost: boolean,
): boolean {
  const generation = existing?.generations.at(-1);
  return entry.activity === "stalled"
    && entry.activityReason === "jsonl_turn_stalled"
    && entry.proc !== "running"
    && entry.pid === null
    && generation?.path === entry.path
    /* A successor generation keeps the provider host that created it as
       historical provenance. That birth record does not keep a later dead
       process alive. For such generations, a current dead/unhosted registry
       row is the durable release evidence; an absent row remains unknown. */
    && (generation.host === null || hasTerminalRegisteredHost)
    && !hasActiveRegisteredHost;
}

/** Transcript paths a registered host still owns. A host in any of these
    statuses can append real provider work at any moment, so transcript-only
    release evidence must not outrank it. */
function activeRegisteredHostPaths(snapshot: ReturnType<AgentRegistry["readOnlySnapshot"]>): Set<string> {
  return new Set(Object.values(snapshot.entries)
    .filter((entry) => entry.artifactPath
      && ["starting", "live", "idle", "handoff"].includes(entry.status)
      && (entry.host !== null || entry.structuredHost !== null))
    .map((entry) => entry.artifactPath!));
}

/** Whether this exact current generation has a terminal durable host row. */
function terminalRegisteredHost(
  snapshot: ReturnType<AgentRegistry["readOnlySnapshot"]>,
  engine: MigrationEngine,
  conversation: RegistryConversation | null,
  pathname: string,
): boolean {
  const generation = conversation?.generations.at(-1);
  if (!generation || generation.path !== pathname) return false;
  const entry = snapshot.entries[sessionKeyId({ engine, sessionId: generation.id })];
  return entry?.artifactPath === pathname
    && (entry.status === "dead" || entry.status === "unhosted")
    && entry.host === null
    && (entry.structuredHost?.process ?? null) === null
    && entry.claimOwner === null
    && entry.pendingAction === null;
}

function hasActiveRegisteredHost(registry: AgentRegistry, pathname: string): boolean {
  return activeRegisteredHostPaths(registry.readOnlySnapshot()).has(pathname);
}

/** Issue #516 — a Claude recovery tail (replayed continuation, synthetic
    `No response requested.` no-op, interrupt sentinel) releases the turn on
    transcript evidence alone. That evidence describes a session that already
    exited; while a host is still registered for the path the turn stays busy,
    because its next record can be genuine provider work. */
function hostFencedTurn(observed: TranscriptTurnResult, hasActiveHost: boolean): TurnState {
  return observed.recoveryReleased && hasActiveHost
    ? { state: "busy", source: "lifecycle", terminalAt: null }
    : observed.turn;
}

/** A registered structured host owns its own turn lifecycle (issue #1028).
    A pane-less host has no composer for the scanner to observe, and Claude's
    CLI never writes a `result` record into its transcript, so re-deriving the
    turn from those bytes projects a FINISHED structured turn as busy forever
    and the switch waiting on it never leaves `waiting-turn`.

    The host's own durable `activeTurnRef` says it plainly, and says it live:
    it is persisted on every material host state change, it is re-read on each
    check, and it flips back the instant a turn starts — so unlike a recorded
    release it cannot outlive the state it describes. A dead or unhosted row is
    NOT evidence: its columns are cleared on release, and a source with no live
    host is exactly the case the transcript projection already governs. */
function structuredHostTurnReleased(
  registry: AgentRegistry,
  engine: AgentEngine,
  generation: { id: string; path: string },
): boolean {
  return structuredEntryTurnReleased(registry.hostEntry({ engine, sessionId: generation.id }), generation.path);
}

function structuredEntryTurnReleased(entry: RegistryFile["entries"][string] | null, pathname: string): boolean {
  const host = entry?.structuredHost;
  if (!host || entry!.artifactPath !== pathname) return false;
  if (entry!.status !== "live" && entry!.status !== "idle") return false;
  /* Only a row a live engine process still backs is evidence. A released or
     restart-orphaned row keeps `activeTurnRef: null` because nothing recorded
     a turn on it, not because a turn ended — reading that as a release would
     hand the successor a source whose host may be mid-turn. Verified identity,
     not a bare pid: a recycled pid must not resurrect a dead row. */
  return host.process !== null
    && host.process.startIdentity !== null
    && procBackend.processIdentity(host.process.pid) === host.process.startIdentity
    && host.activeTurnRef === null;
}

/** The other half of the same statement (issue #1810): a live structured host
    that records an active turn is inside one, whatever the transcript's last
    record says. Between a host taking a turn and the CLI journaling its prompt
    the file still ends on the previous turn's terminal record. The evidence
    bar is the one above: a verified live process, never a bare row, so a host
    that is gone holds nothing open and the transcript governs again. A host
    that has exited and waits for its parent's reap is gone in that sense: it
    keeps its pid and start identity for as long as the reap is outstanding,
    and it will never end the turn its row still names. */
function structuredHostTurnActive(
  registry: AgentRegistry,
  engine: AgentEngine,
  generation: { id: string; path: string },
): boolean {
  const entry = registry.readOnlySnapshot().entries[sessionKeyId({ engine, sessionId: generation.id })];
  const host = entry?.structuredHost;
  if (!host || entry!.artifactPath !== generation.path) return false;
  if (entry!.status !== "live" && entry!.status !== "idle") return false;
  return host.activeTurnRef !== null
    && host.process !== null
    && host.process.startIdentity !== null
    && procBackend.processIdentity(host.process.pid) === host.process.startIdentity
    && !procBackend.processExited(host.process.pid);
}

/** The generation an in-flight migration is moving off, matching the source
    `advanceConversationMigration` resolves for the provider. */
function migrationSourceGeneration(conversation: RegistryConversation) {
  const sourceGenerationId = conversation.migration?.sourceGenerationId;
  return conversation.generations.find((generation) => generation.id === sourceGenerationId)
    ?? conversation.generations.at(-1);
}

function projectedInventoryTurn(
  entry: FileEntry,
  parsed: ConversationObservation["turn"] | null,
  existing: RegistryConversation | null,
  releasedDeadTurn: boolean,
): ConversationObservation["turn"] {
  if (!parsed) {
    if (existing && (existing.turn.state === "busy" || existing.turn.state === "unknown")) {
      return { state: existing.turn.state, source: existing.turn.source, terminalAt: existing.turn.terminalAt };
    }
    return { state: "unknown", source: "empty", terminalAt: null };
  }

  const activityComplete = entry.derivationComplete !== false;
  if (parsed.state === "busy" && activityComplete && (
    entry.activityReason === "pane_at_composer"
    || currentPaneWall(entry)
    || releasedDeadTurn
  )) {
    return { state: "idle", source: "empty", terminalAt: null };
  }
  if (parsed.state === "unknown" && activityComplete && (entry.activity === "idle" || entry.activity === "recent")) {
    return { state: "idle", source: "empty", terminalAt: null };
  }
  return parsed;
}

/** Latest `deliveredAt` per canonical conversation. The reaper reads a
    delivery settled at or after `turn.observedAt` as a turn nobody has looked
    at since (see `deliveryFencesTurn`), so a re-read after that delivery is
    new evidence even when the transcript did not move. */
async function latestDeliveredAt(snapshot: RegistryFile): Promise<Map<ViewerConversationId, number>> {
  const latest = new Map<ViewerConversationId, number>();
  await forEachCooperatively(registryRowKeys(snapshot.heldDeliveries), key => {
    const delivery = snapshot.heldDeliveries[key]!;
    if (delivery.state !== "delivered" || !delivery.deliveredAt) return;
    const deliveredAt = Date.parse(delivery.deliveredAt);
    if (!Number.isFinite(deliveredAt)) return;
    const conversationId = resolveConversationAlias(snapshot, delivery.conversationId);
    latest.set(conversationId, Math.max(latest.get(conversationId) ?? deliveredAt, deliveredAt));
  });
  return latest;
}

/**
 * Whether a complete re-read says nothing the row does not already hold
 * (#1990). The stored observation must already cover the transcript's current
 * content (taken at or after its mtime), project the same turn, and postdate
 * every delivery to the conversation. Restamping such a row every cycle
 * rewrote every scanned conversation and advanced the registry revision, which
 * made every reader reload the full snapshot.
 */
function observationUnchanged(
  existing: RegistryConversation | null,
  turn: ConversationObservation["turn"],
  mtimeMs: number,
  deliveredAt: number | null,
): existing is RegistryConversation & { turn: { observedAt: string } } {
  if (!existing?.turn.observedAt) return false;
  const observedAt = Date.parse(existing.turn.observedAt);
  if (!Number.isFinite(observedAt) || observedAt < mtimeMs) return false;
  if (existing.turn.state !== turn.state
    || existing.turn.source !== turn.source
    || existing.turn.terminalAt !== turn.terminalAt) return false;
  return deliveredAt === null || deliveredAt < observedAt;
}

type InventoryPathFacts = Omit<ReturnType<AgentRegistry["inventoryPathFacts"]>, "pendingArtifactReceipt" | "accountId">;

async function inventory(
  files: FileEntry[],
  registry: AgentRegistry,
  snapshot: RegistryFile | null,
  onTranscriptRead?: (pathname: string, complete: boolean) => void,
  inventoryStartedAt = Date.now(),
): Promise<ConversationObservation[]> {
  const conversationByPath = new Map<string, RegistryConversation>();
  const launchProfileByPath = new Map<string, RegistryConversation["generations"][number]["launchProfile"]>();
  const hostedPaths = snapshot && activeRegisteredHostPaths(snapshot);
  const deliveredAt = snapshot && await latestDeliveredAt(snapshot);
  await forEachCooperatively(snapshot ? Object.values(snapshot.conversations) : [], (conversation) => {
    for (const generation of conversation.generations) {
      if (!conversationByPath.has(generation.path)) conversationByPath.set(generation.path, conversation);
      if (!launchProfileByPath.has(generation.path)) launchProfileByPath.set(generation.path, generation.launchProfile);
    }
    const current = conversation.generations.at(-1);
    for (const pathname of conversation.continuityPaths) {
      if (!conversationByPath.has(pathname)) conversationByPath.set(pathname, conversation);
      if (current && !launchProfileByPath.has(pathname)) launchProfileByPath.set(pathname, current.launchProfile);
    }
  });
  if (snapshot && registryHasLookupIndex(snapshot)) {
    await forEachCooperatively(files, ({ path }) => {
      if (launchProfileByPath.has(path)) return;
      const receipt = registryRowsMatching(snapshot, "receipts", "artifactPath", path)[0];
      if (receipt?.artifactPath) launchProfileByPath.set(path, receipt.launchProfile);
    });
  } else if (snapshot) await forEachCooperatively(registryRowKeys(snapshot.receipts), key => {
    const receipt = snapshot.receipts[key]!;
    if (receipt.artifactPath && !launchProfileByPath.has(receipt.artifactPath)) {
      launchProfileByPath.set(receipt.artifactPath, receipt.launchProfile);
    }
  });
  /* The root marker is a conversation identity, so it is resolved through the
     alias chain (#708): adopting a lookalike fork conversation into its source
     must not leave the configured root naming a merged-away id. */
  const configuredRootId = process.env.LLV_ROOT_CONVERSATION_ID;
  const configuredRoot = configuredRootId?.startsWith("conversation_")
    ? registry.canonicalConversationId(configuredRootId as ViewerConversationId)
    : configuredRootId;
  const observations: ConversationObservation[] = [];
  await forEachCooperatively(files, (entry) => {
    const engine = engineOf(entry);
    if (!engine) return;
    const existingInSnapshot = conversationByPath.get(entry.path) ?? null;
    const keyed = snapshot ? null : registry.inventoryPathFacts(engine, entry.path, entry.parent);
    const facts: InventoryPathFacts = keyed ?? {
      conversation: existingInSnapshot,
      profile: launchProfileByPath.get(entry.path),
      parentId: entry.parent ? conversationByPath.get(entry.parent)?.id ?? null : null,
      hosted: hostedPaths!.has(entry.path),
      terminalHost: terminalRegisteredHost(snapshot!, engine, existingInSnapshot, entry.path),
      lastDeliveredAt: existingInSnapshot ? deliveredAt!.get(existingInSnapshot.id) ?? null : null,
    };
    const { conversation: existing, profile: currentProfile, parentId, hosted: hostedPath } = facts;
    const owner = accountManager.resolveTranscriptOwner(engine, entry.path,
      keyed ? { transcriptAccountId: () => keyed.accountId } : undefined);
    const mtimeMs = entry.mtime * 1000;
    const observedTurn = transcriptTurnResult(entry.path, entry.size, mtimeMs, engine);
    onTranscriptRead?.(entry.path, observedTurn.complete);
    const parsed = observedTurn.complete ? hostFencedTurn(observedTurn, hostedPath) : null;
    const releasedDeadTurn = deadStalledTurn(
      entry,
      existing,
      hostedPath,
      facts.terminalHost,
    );
    if (observedTurn.complete && entry.derivationComplete !== false && (
      entry.activityReason === "pane_at_composer"
      || currentPaneWall(entry)
      || releasedDeadTurn
    )) {
      recordTranscriptComposerRelease(entry.path, entry.size, mtimeMs, engine);
    }
    const turn = projectedInventoryTurn(entry, parsed, existing, releasedDeadTurn);
    const transcriptIdentity = { size: entry.size, mtimeMs };
    observations.push({
      engine,
      path: entry.path,
      accountId: owner?.accountId ?? null,
      launchProfile: emptyLaunchProfile({
        cwd: currentProfile?.cwd || entry.cwd || headCwd(entry.path, { maxLines: 40, identity: transcriptIdentity }) || "",
        model: currentProfile?.model ?? entry.launchModel ?? entry.model,
        effort: currentProfile?.effort ?? entry.effort ?? null,
        fast: currentProfile?.fast ?? null,
        permissionMode: currentProfile?.permissionMode ?? null,
        readOnly: currentProfile?.readOnly ?? null,
        sandbox: currentProfile?.sandbox ?? null,
        title: durableSemanticTitle(entry.title) ?? durableSemanticTitle(currentProfile?.title),
        project: entry.project || currentProfile?.project || null,
        parentConversationId: parentId ?? currentProfile?.parentConversationId ?? null,
        role: configuredRoot && existing?.id === configuredRoot ? "root" : currentProfile?.role ?? "worker",
        goal: entry.goal ?? currentProfile?.goal ?? null,
        plan: entry.plan ?? currentProfile?.plan ?? null,
      }),
      turn,
      // Path-derived engine-native parent (issue #339). The scanner already
      // resolved `entry.parent` from the subagent path grammar; carrying it as
      // an explicit observation field lets registry reconciliation establish the
      // lineage edge against the post-admission index, even for a parent first
      // discovered in this same inventory cycle.
      parentArtifactPath: entry.parent,
      // Provider-fork history (issue #708). The scanner resolved this from the
      // FIRST `session_meta` row — a fork replays its ancestor's header as row
      // two — and carries it on the entry, including through the persisted scan
      // snapshot. Reconciliation reads it there instead of opening the
      // transcript again; only an entry no scanner has described (an absent
      // field, not a null one) falls back to the header, which is what still
      // adopts forks discovered outside a scan.
      forkSourceThreadId: engine === "codex"
        ? entry.nativeForkSourceThreadId === undefined
          ? nativeCodexForkSourceThreadId(entry.path, entry.size, mtimeMs)
          : entry.nativeForkSourceThreadId
        : null,
      expectedTurnObservedAt: existing?.turn.observedAt ?? null,
      startedAt: entry.sessionStartedAt ?? headSessionStartedAt(entry.path, transcriptIdentity),
      observedAt: !observedTurn.complete && existing?.turn.observedAt
        ? existing.turn.observedAt
        : observationUnchanged(existing, turn, mtimeMs, facts.lastDeliveredAt)
          ? existing.turn.observedAt
          // ISO stamps must still cover the file's fractional millisecond mtime.
          : new Date(Math.max(Math.ceil(mtimeMs), inventoryStartedAt)).toISOString(),
    });
  });
  return observations;
}

/**
 * Follow an adopted provider fork's board placement onto the conversation that
 * now owns it (#708).
 *
 * The fork used to render as its own card, so the operator's `manual` and
 * `expanded` entries name its transcript path. Aliasing that path to the
 * conversation's current generation keeps those decisions attached to the
 * surviving card instead of stranding them on a path that no longer renders.
 *
 * Pairs the board already records are dropped here, against the same read that
 * resolves `hidden`. `remapBoardPaths` would reach the same answer, but only
 * after taking the board write lock and re-reading the file — every 60s
 * controller tick and every reaper pass, per project with an adopted fork. A
 * project whose forks are all aliased is skipped outright, so a replay costs one
 * board read and no lock at all.
 *
 * The remap runs with the target's placement authoritative, because here the
 * survivor is not a successor generation of the fork — it is the conversation
 * the fork was always a duplicate of. A fork adopted before it ever rendered
 * carries no membership at all, and a default remap would read that absence as
 * "this card is not placed" and strip the root's own pin, taking the operator's
 * canonical card off the board with no way back.
 *
 * A fork the operator had already hidden is deliberately left unaliased. Hiding
 * a duplicate card is a statement about the duplicate, and an alias would carry
 * it onto the survivor and take the real conversation off the board. The hidden
 * entry stays on file untouched; it simply names a path that no longer draws.
 */
async function repairAdoptedForkBoardPlacements(
  conversations: readonly RegistryConversation[],
  remapPaths: typeof remapDurableBoardPaths,
): Promise<void> {
  const byProject = new Map<string, { from: string; to: string }[]>();
  const boards = new Map<string, BoardProjectStateV1 | null>();
  await forEachCooperatively(conversations, (conversation) => {
    if (conversation.engine !== "codex" || conversation.providerForkPaths.length === 0) return;
    const current = conversation.generations.at(-1);
    if (!current) return;
    const project = conversation.projectOwnership?.project || current.launchProfile.project;
    if (!project) return;
    if (!boards.has(project)) {
      try {
        boards.set(project, boardFor(project));
      } catch (error) {
        /* One project's board being malformed or unreadable used to abort the
           whole reconciliation cycle, taking every other project's inventory
           down with it. Skip this project's placement repair and carry on. */
        boards.set(project, null);
        console.warn("[account-migration] adopted fork board placement skipped", {
          project,
          error: safeProviderDiagnostic(error),
        });
      }
    }
    const board = boards.get(project);
    if (!board) return;
    const hidden = new Set(board.prefs.hidden);
    const aliases = board.pathAliases ?? {};
    const pairs = conversation.providerForkPaths
      .filter((pathname) => pathname !== current.path && !hidden.has(pathname) && aliases[pathname] !== current.path)
      .map((from) => ({ from, to: current.path }));
    if (pairs.length === 0) return;
    byProject.set(project, [...(byProject.get(project) ?? []), ...pairs]);
  });
  await forEachCooperatively([...byProject], ([project, pairs]) => {
    try {
      remapPaths(project, pairs, { targetPlacementAuthoritative: true });
    } catch (error) {
      console.warn("[account-migration] adopted fork board placement deferred", {
        project,
        paths: pairs.length,
        error: safeProviderDiagnostic(error),
      });
    }
  });
}

/** Assemble only the paths a scan changed, through the existing keyed API.
    Parent paths participate even when their own transcript did not change. */
function incrementalInventorySnapshot(registry: AgentRegistry, files: FileEntry[]): RegistryFile {
  const paths = new Set(files.filter(file => engineOf(file) !== null).flatMap(file => file.parent ? [file.path, file.parent] : [file.path]));
  let result: RegistryFile | undefined;
  for (const pathname of paths) {
    const scoped = registry.activityConversationSnapshot(pathname);
    // An untracked path may belong to a pending launch whose receipt has not
    // acquired a conversation/path index yet. Preserve its launch profile on
    // that cold path; a known path needs only its own receipt/host evidence.
    if (!Object.keys(scoped.conversations).length) return registry.readOnlySnapshot();
    Object.assign(scoped.entries, registry.spawnRecoverySnapshot(Object.keys(scoped.receipts)).entries);
    if (!result) { result = scoped; continue; }
    for (const collection of ["entries", "receipts", "conversations", "conversationAliases", "heldDeliveries"] as const) {
      Object.assign(result[collection], scoped[collection]);
    }
  }
  return result ?? registry.activityConversationSnapshot("");
}

export async function reconcileMigrationInventory(
  registry: AgentRegistry = agentRegistry(),
  files?: FileEntry[],
  options: MigrationCoordinatorOptions = {},
): Promise<ReturnType<AgentRegistry["snapshot"]>> {
  const entries = files ?? await listFiles();
  const observations = await inventory(entries, registry, options.incrementalInventory
    ? incrementalInventorySnapshot(registry, entries) : registry.readOnlySnapshot(), options.onTranscriptRead);
  let snapshot: RegistryFile;
  if (options.readOnlySnapshot) {
    if (options.incrementalInventory) {
      if (observations.length) await registry.deliveryWriteOrBusy({ label: "inventory.reconcile" }, () =>
        registry.reconcileConversations(observations, { snapshot: false }));
    } else (await registry.deliveryWriteOrBusy({ label: "registry.reconcileConversations" }, registry.reconcileConversations.bind(registry, observations, { snapshot: false })));
    snapshot = options.incrementalInventory
      ? incrementalInventorySnapshot(registry, entries) : registry.readOnlySnapshot();
  } else {
    snapshot = (await registry.deliveryWriteOrBusy({ label: "registry.reconcileConversations" }, () => registry.reconcileConversations(observations)));
  }
  if (!options.deferBoardRepair) {
    await repairAdoptedForkBoardPlacements(
      Object.values(snapshot.conversations),
      options.remapBoardPaths ?? remapDurableBoardPaths,
    );
  }
  return snapshot;
}

/** Reuse the legacy observation rules with one path's facts at a time.
    No registry snapshot or cold-key index survives a page boundary. */
export async function reconcilePagedMigrationInventory(
  registry: AgentRegistry,
  files: FileEntry[],
  onTranscriptRead?: (pathname: string, complete: boolean) => void,
  firstNativePaths?: ReadonlySet<string>,
  startedAt = Date.now(),
): Promise<void> {
  const first = firstNativePaths ?? new Set([...inventoryCatalogRows(files)]
    .filter(row => row.firstNativePath).map(row => row.file.path));
  for (let offset = 0; offset < files.length; offset += INVENTORY_PAGE_SIZE) {
    const observations = await inventory(files.slice(offset, offset + INVENTORY_PAGE_SIZE), registry, null, onTranscriptRead, startedAt);
    // Keep admission in catalog order, even for multiple paths of one native
    // session. If a parent comes later, resolve edges in the same order once
    // all identities exist. Never extend a transaction to reach the parent.
    const positions = new Map(observations.map((row, index) => [row.path, index]));
    const deferLineage = observations.some((row, index) =>
      row.parentArtifactPath && (positions.get(row.parentArtifactPath) ?? -1) > index);
    const write = async (row: ConversationObservation, lineage?: "defer" | "only") => {
      await registry.deliveryWriteOrBusy({ label: "inventory.reconcile" }, () =>
        registry.reconcileConversations([row], { snapshot: false, inventoryPage: true, firstNativePaths: first, lineage }));
      await new Promise<void>(resolve => setTimeout(resolve, INVENTORY_WRITER_GAP_MS));
    };
    for (const row of observations) await write(row, deferLineage ? "defer" : undefined);
    if (deferLineage) {
      for (const row of observations) {
        if (row.parentArtifactPath || row.launchProfile.parentConversationId) await write(row, "only");
      }
    }
  }
}

/** Provider history commits per artifact. Path-pending correlation still
    waits for all its witnesses, within a bounded admission. */
export async function reconcileInventoryCatalogRepairs(registry: AgentRegistry, files?: FileEntry[]): Promise<void> {
  async function* pages() {
    if (files) {
      for (let offset = 0; offset < files.length; offset += INVENTORY_PAGE_SIZE) yield files.slice(offset, offset + INVENTORY_PAGE_SIZE);
      return;
    }
    for await (const { rows } of inventoryCatalogPages()) yield rows.map(row => row.file);
  }
  const pendingStamp = registry.inventoryPathPendingStamp();
  const startedAt = Date.now();
  const candidates: FileEntry[] = [];
  let pendingOverflow = false;
  for await (const batch of pages()) {
    const page = batch.flatMap(file => {
      const engine = engineOf(file);
      if (!engine) return [];
      const forkSourceThreadId = engine === "codex" && file.nativeForkSourceThreadId === undefined
        ? nativeCodexForkSourceThreadId(file.path, file.size, file.mtime * 1000)
        : file.nativeForkSourceThreadId;
      return [{ file, engine, path: file.path, parentArtifactPath: file.parent, forkSourceThreadId,
        startedAt: engine === "codex" ? file.sessionStartedAt ?? headSessionStartedAt(file.path, {
          size: file.size, mtimeMs: file.mtime * 1000,
        }) : null }];
    });
    for (const row of registry.inventoryCatalogCandidates(page)) {
      if (row.forkSourceThreadId) {
        await registry.deliveryWriteOrBusy({ label: "inventory.provider-fork" }, () =>
          registry.repairInventoryProviderFork({ ...row, observedAt: new Date(Math.max(startedAt, Math.ceil(row.file.mtime * 1000))).toISOString() }));
        continue;
      }
      if (candidates.length < INVENTORY_PAGE_SIZE) candidates.push(row.file);
      else pendingOverflow = true;
    }
    // Board writes are replayed from the marker after an interrupted pass.
    for (const row of page) {
      if (!row.forkSourceThreadId) continue;
      const owner = registry.inventoryAdoptedFork(row.path);
      if (owner) await repairAdoptedForkBoardPlacements([owner], remapDurableBoardPaths);
    }
    await yieldToRuntime();
  }
  if (!candidates.length || pendingOverflow) return;
  const observations = await inventory(candidates, registry, null);
  await registry.deliveryWriteOrBusy({ label: "inventory.catalog-repair" }, () => {
    if (registry.inventoryPathPendingStamp() !== pendingStamp) return;
    registry.reconcileConversations(observations, { snapshot: false, inventoryPage: true, correlatePending: true });
  });
}

function previewFromSnapshot(engine: MigrationEngine, targetId: string, registry: AgentRegistry): MigrationPreview {
  const snapshot = registry.readOnlySnapshot();
  const target = (engine === "claude" ? accountManager.resolveSpawn("claude", targetId) : accountManager.resolveSpawn("codex", targetId));
  const targetLabel = (engine === "claude" ? listClaudeAccounts() : listCodexAccounts()).find((account) => account.id === target.accountId)?.label ?? target.accountId;
  return {
    targetId,
    targetLabel,
    counts: registry.migrationScope(engine, targetId),
    previewRevision: snapshot.engineRouting[engine].revision,
  };
}

export async function previewMigration(
  engine: MigrationEngine,
  targetId: string,
  registry: AgentRegistry = agentRegistry(),
): Promise<MigrationPreview> {
  // AccountMigrationController owns inventory scans. The request path projects
  // its durable snapshot so preview stays mutation-free and avoids transcript I/O.
  return previewFromSnapshot(engine, targetId, registry);
}

export async function createMigrationIntent(
  engine: MigrationEngine,
  targetId: string,
  origin: MigrationOrigin,
  requestId: string = crypto.randomUUID(),
  previewRevision?: number,
  scope: MigrationScope = "active",
  registry: AgentRegistry = agentRegistry(),
  evidence: MigrationIntent["evidence"] = null,
): Promise<{ intent: MigrationIntent; preview: MigrationPreview }> {
  // The revision fence below detects controller updates after confirmation.
  // Re-scanning here would add request latency and invalidate its own preview.
  const preview = previewFromSnapshot(engine, targetId, registry);
  const written = await withViewerOperation("registry.write", () => registry.accountMutationWrite("registry.commitMigrationIntent", () => registry.commitMigrationIntent({
    engine,
    targetId,
    origin,
    requestId,
    expectedRevision: previewRevision ?? preview.previewRevision,
    evidence,
    scope,
  })));
  if (!written.acquired) throw new RegistryWriterBusyError("registry.commitMigrationIntent");
  return { intent: written.value, preview };
}

function isCopyOnly(value: SuccessorProviderPort | HistoryCopyPort): value is HistoryCopyPort {
  return "copy" in value;
}

function copyAdapter(copy: HistoryCopyPort): SuccessorProviderPort {
  return {
    virtualSource: true,
    async create(input) {
      const successor = await copy.copy({
        engine: input.engine,
        sourcePath: input.source.path,
        targetHome: input.targetAccountId,
        conversationId: input.conversationId,
      });
      return {
        operationId: input.operationId,
        nativeId: successor.nativeId,
        path: successor.path,
        continuityPaths: [],
        historyHash: "legacy-copy-port",
        host: { kind: "tmux", identity: "legacy-copy-port", epoch: 1, verifiedAt: new Date().toISOString() },
      };
    },
    async verify() {},
  };
}

function productionProvider(): SuccessorProviderPort {
  return new RegisteredSuccessorProvider();
}

function terminalMigrationPhase(phase: string): boolean {
  return phase === "committed" || phase === "rolled-back" || phase === "failed-recoverable";
}

function successorCreationReady(conversation: RegistryConversation, registry: AgentRegistry): boolean {
  const sourcePath = conversation.generations.at(-1)?.path;
  const unmaterializedEmptyTurn = conversation.turn.state === "unknown"
    && conversation.turn.source === "empty"
    && Boolean(sourcePath)
    && !fs.existsSync(sourcePath!);
  const source = migrationSourceGeneration(conversation);
  const hostReleased = source !== undefined && structuredHostTurnReleased(registry, conversation.engine, source);
  if (conversation.turn.state !== "terminal"
    && conversation.turn.state !== "idle"
    && !unmaterializedEmptyTurn
    && !hostReleased) return false;
  return !registry.pendingDeliveries(conversation.id).some((delivery) => delivery.state === "delivery-uncertain");
}

/** A source whose launch never produced a transcript (#2057). A non-virtual
    provider forks the source's history, so a missing file keeps a migration
    waiting, which is right for a running conversation whose file is briefly
    unavailable. A launch that never started has no history to fork and never
    will: the only thing that could write its transcript is its first message,
    held behind this migration. It is told apart by the registry's own record,
    never by the absent file alone: its launch receipt never saw the artifact
    materialize, inventory never observed a turn, no message ever reached the
    engine, and no host is running a turn on the path. */
function sourceNeverStarted(
  registry: AgentRegistry,
  conversation: RegistryConversation,
  source: RegistryConversation["generations"][number],
): boolean {
  if (conversation.turn.state !== "unknown" || conversation.turn.observedAt !== null) return false;
  if (fs.existsSync(source.path)) return false;
  const snapshot = registry.readOnlySnapshot();
  const unmaterializedLaunch = registryReceiptsForConversation(snapshot, conversation.id).some((receipt) =>
    receipt.purpose === "launch"
    && resolveConversationAlias(snapshot, receipt.conversationId) === conversation.id
    && receipt.artifactLifecycle === "pending"
    && (receipt.artifactPath === null || receipt.artifactPath === source.path));
  if (!unmaterializedLaunch) return false;
  const reachedEngine = conversationRegistryEntries(snapshot, "heldDeliveries", conversation.id).some(([, delivery]) =>
    resolveConversationAlias(snapshot, delivery.conversationId) === conversation.id
    && (delivery.state === "delivered" || delivery.state === "delivery-uncertain" || delivery.attempts > 0));
  if (reachedEngine) return false;
  return !hasActiveRegisteredHost(registry, source.path)
    || structuredHostTurnReleased(registry, conversation.engine, source);
}

function completeProviderTurnObservation(
  conversation: RegistryConversation,
  source: RegistryConversation["generations"][number],
  virtualSource: boolean,
  registry: AgentRegistry,
): boolean {
  let before: fs.Stats;
  try {
    before = fs.statSync(source.path);
  } catch (error) {
    return virtualSource && (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  const observed = transcriptTurnResult(source.path, before.size, before.mtimeMs, conversation.engine);
  if (!observed.complete) return false;
  let after: fs.Stats;
  try {
    after = fs.statSync(source.path);
  } catch {
    return false;
  }
  if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) return false;
  /* A verified live host inside a turn speaks before any reading of the file
     (#1810). It has not journaled its prompt yet, so the tail is the turn
     before, and so is a composer release cached against these same bytes: a
     dead stalled turn released while no host existed stays cached until the
     file changes, and the host that has since taken a turn has not changed
     it. A host whose process is gone fails the check and fences nothing. */
  if (structuredHostTurnActive(registry, conversation.engine, source)) return false;
  /* An explicit composer release is the operator's own signal and outranks
     the recovery-tail host fence: a live-but-idle host at the composer must
     not hold the reseat hostage. */
  if (observed.composerReleased) return true;
  /* The same statement, from the one host that can make it about itself: a
     live structured host with no active turn is at its composer, and its own
     lifecycle outranks a transcript projection that cannot release (#1028).
     It supersedes the coarse "a host is registered" fence below, which exists
     because a registered host MIGHT still write — this one says it is not. */
  if (structuredHostTurnReleased(registry, conversation.engine, source)) return true;
  /* A host registered between inventory and creation still owns a recovery
     tail's turn (issue #516), so its release must not reach the provider. */
  if (observed.recoveryReleased && hasActiveRegisteredHost(registry, source.path)) return false;
  if (observed.turn.state === "terminal") return true;

  /* A crashed Codex rollout can retain its final task_started record forever.
     An inventory release plus a stable file with no writable holder proves
     that this generation has no provider turn left to preserve. */
  const releasedAt = conversation.turn.observedAt ? Date.parse(conversation.turn.observedAt) : Number.NaN;
  const deadCodexSourceWasReleased = conversation.engine === "codex"
    && conversation.turn.state === "idle"
    && source.host === null
    && Number.isFinite(releasedAt)
    && releasedAt >= after.mtimeMs
    && !writingHolders([source.path], true).has(source.path);
  return deadCodexSourceWasReleased;
}

export interface MigrationCoordinatorOptions {
  /** The reconfigure operation executing this switch, when the caller IS that
      executor (issue #1028). Every other caller defers to it — see
      {@link reconfigureOwnsMigration}. */
  reconfigureOperationId?: string;
  remapBoardPaths?: typeof remapDurableBoardPaths;
  transferBoardPathPlacements?: typeof transferDurableBoardPathPlacements;
  deferBoardRepair?: boolean;
  /** The inventory worker reads the result without changing it. */
  readOnlySnapshot?: boolean;
  /** A scanner delta: read and repair only its conversations and parents. */
  incrementalInventory?: boolean;
  /** Reports transcript reads that cannot yet safely acknowledge an inventory path. */
  onTranscriptRead?: (pathname: string, complete: boolean) => void;
  ownsOperation?: () => Promise<boolean>;
  /** Synchronous authority at provider and registry effect boundaries. */
  assertCurrent?: () => void;
  /** Asked right before the successor is created and at every ownership
      check of its publication, the controller's registration included; a
      throw fails the switch like any provider failure, and a successor
      already created is discarded. A pipeline's runtime switch passes its
      project's allowed accounts through here. */
  authorizeTarget?: () => void | Promise<void>;
}

interface BoardRepairPlan {
  conversationId: ViewerConversationId;
  operationId: string;
  project: string;
  previousProject: string | null;
  placementPaths: string[];
  pairs: { from: string; to: string }[];
  provisionalManual: string[];
}

function boardRepairPlan(conversation: RegistryConversation): BoardRepairPlan | null {
  if (conversation.migration?.phase !== "committed") return null;
  const successor = conversation.generations.at(-1);
  const source = conversation.generations.find((generation) => generation.id === conversation.migration?.sourceGenerationId)
    ?? conversation.generations.at(-2);
  if (!source || !successor || source.id === successor.id) return null;
  const project = successor.launchProfile.project || source.launchProfile.project || "other";
  if (conversation.migration.boardProject === project
    && conversation.migration.boardOperationId === conversation.migration.operationId) return null;
  const continuityPaths = [...new Set([
    ...conversation.continuityPaths,
    ...(conversation.migration.providerReceipt?.continuityPaths ?? []),
  ])];
  const archivedGenerationPaths = conversation.generations.slice(0, -1).map((generation) => generation.path);
  const sources = [...new Set([...archivedGenerationPaths, ...continuityPaths])].filter((pathname) => pathname !== successor.path);
  return {
    conversationId: conversation.id,
    operationId: conversation.migration.operationId,
    project,
    previousProject: conversation.migration.boardPlacementProject
      ?? conversation.migration.boardProject
      ?? source.launchProfile.project,
    placementPaths: [...new Set([...archivedGenerationPaths, source.path, successor.path, ...continuityPaths])],
    pairs: sources.map((from) => ({ from, to: successor.path })),
    provisionalManual: continuityPaths.filter((pathname) => pathname !== successor.path),
  };
}

async function repairCommittedBoardSuccessions(
  conversations: readonly RegistryConversation[],
  registry: AgentRegistry,
  remapPaths: typeof remapDurableBoardPaths,
  transferPlacements: typeof transferDurableBoardPathPlacements,
): Promise<void> {
  const plans: BoardRepairPlan[] = [];
  await forEachCooperatively(conversations, (conversation) => {
    const plan = boardRepairPlan(conversation);
    if (plan) plans.push(plan);
  });
  if (plans.length === 0) return;
  const placementTransfers: { fromProject: string; toProject: string; paths: string[] }[] = [];
  await forEachCooperatively(plans, (plan) => {
    if (plan.previousProject && plan.previousProject !== plan.project) {
      placementTransfers.push({ fromProject: plan.previousProject, toProject: plan.project, paths: plan.placementPaths });
    }
  });
  if (placementTransfers.length > 0) {
    try {
      transferPlacements(placementTransfers);
    } catch (error) {
      console.warn("[account-migration] board project repair deferred", {
        projects: placementTransfers.length,
        error: safeProviderDiagnostic(error),
      });
      return;
    }
  }
  /* A mark the lock refused stays unwritten; the next pass derives the same
     plan from the durable migration and writes it then. */
  if (!await offLoop(registry, "migration.board", plans[0]?.operationId ?? null, () => registry.markMigrationBoardPlacementProjects(
    plans.map((plan) => ({ id: plan.conversationId, operationId: plan.operationId, project: plan.project })),
  ))) return;
  const byProject = new Map<string, BoardRepairPlan[]>();
  await forEachCooperatively(plans, (plan) => {
    const projectPlans = byProject.get(plan.project) ?? [];
    projectPlans.push(plan);
    byProject.set(plan.project, projectPlans);
  });
  const converged: { id: ViewerConversationId; operationId: string; project: string }[] = [];
  await forEachCooperatively([...byProject], ([project, projectPlans]) => {
    try {
      const repaired = remapPaths(
        project,
        projectPlans.flatMap((plan) => plan.pairs),
        { provisionalManual: [...new Set(projectPlans.flatMap((plan) => plan.provisionalManual))] },
      );
      const aliases = repaired.pathAliases ?? {};
      if (!projectPlans.every((plan) => plan.pairs.every(({ from, to }) => aliases[from] === to))) {
        throw new Error("board continuity aliases did not converge");
      }
      converged.push(...projectPlans.map((plan) => ({ id: plan.conversationId, operationId: plan.operationId, project })));
    } catch (error) {
      console.warn("[account-migration] board continuity repair deferred", {
        project,
        conversations: projectPlans.length,
        error: safeProviderDiagnostic(error),
      });
    }
  });
  if (converged.length > 0) await offLoop(registry, "migration.board", converged[0]!.operationId, () => registry.markMigrationBoardProjects(converged));
}

/** The caller's account fence, as a target the switch can no longer use. */
async function authorizeMigrationTarget(options: MigrationCoordinatorOptions): Promise<void> {
  try {
    await options.authorizeTarget?.();
  } catch {
    throw new MigrationTargetUnavailableError("not-allowed", "target account is no longer allowed for this conversation");
  }
}

async function cleanupDiscardedSuccessor(
  provider: SuccessorProviderPort,
  receipt: ProviderReceipt | null,
  latest: RegistryConversation,
  registry: AgentRegistry,
): Promise<void> {
  if (!receipt) return;
  const committed = latest.migration?.phase === "committed";
  const current = latest.generations.at(-1);
  const ownsCommittedHost = current?.host !== null && current?.host !== undefined
    && sameGenerationHostEvidence(current.host, receipt.host);
  if (committed && current?.id === receipt.nativeId && current.path === receipt.path && ownsCommittedHost) {
    await offLoop(registry, "migration.cleanup", receipt.operationId, () => registry.completeSuccessorCleanup(receipt.operationId));
    return;
  }
  /* A queue write the lock refused still runs the provider's cleanup; only a
     cleanup that also fails leaves the discarded successor as a crash before
     the queue write would. A refused completion or failure record leaves the
     pending row, which the next pass's cleanup finishes. */
  if (!await offLoop(registry, "migration.cleanup", receipt.operationId, () => registry.queueSuccessorCleanup(latest.id, receipt))) {
    console.warn("[account-migration] successor cleanup could not be queued", { operationId: receipt.operationId });
  }
  try {
    const worker = conversationWorker(latest.id);
    await provider.cleanup?.(receipt);
    const retired = provider.cleanup && worker?.binding === receipt.operationId
      ? { conversationId: latest.id, grant: worker.grant_id } : undefined;
    await offLoop(registry, "migration.cleanup", receipt.operationId, () => registry.completeSuccessorCleanup(receipt.operationId, retired));
    if (retired) await releaseRetiredSuccessor(registry, registry.conversation(latest.id) ?? latest);
  } catch (error) {
    await offLoop(registry, "migration.cleanup", receipt.operationId,
      () => registry.recordSuccessorCleanupFailure(receipt.operationId, error instanceof Error ? error.message : String(error)));
  }
}

/** An applying reconfigure owns the switch and the source host's release. */
function reconfigureOwnsMigration(conversation: RegistryConversation, executingOperationId?: string): boolean {
  const reconfigure = conversation.reconfigure;
  if (reconfigure?.status !== "applying" || reconfigure.accountId !== conversation.migration?.targetId) return false;
  return reconfigure.operationId !== executingOperationId;
}

async function finishMigratedWriter(registry: AgentRegistry, conversation: RegistryConversation): Promise<void> {
  const migration = conversation.migration;
  if (migration?.phase !== "committed" || reconfigureOwnsMigration(conversation)) return;
  const key = { engine: conversation.engine, sessionId: migration.sourceGenerationId };
  const row = registry.hostEntry(key);
  if (!row?.structuredWriterRetired || !row.structuredHost) return;
  const { retireMigratedStructuredHost } = await import("@/lib/runtime/structuredHostControl");
  try {
    await retireMigratedStructuredHost(registry, conversation.id, key, migration.operationId);
  } catch (error) {
    // The fenced row remains visible and the committed-migration sweep can resume teardown.
    console.warn("[account-migration] predecessor retirement deferred", {
      operationId: migration.operationId, error: safeProviderDiagnostic(error),
    });
  }
}

function sameTargetReconfigureCanReuseSuccessor(
  conversation: RegistryConversation,
  receipt: ProviderReceipt,
): boolean {
  const migration = conversation.migration;
  const reconfigure = conversation.reconfigure;
  return migration?.phase === "verifying"
    && migration.providerReceipt !== null
    && sameProviderReceiptOutcome(migration.providerReceipt, receipt)
    && reconfigure?.status === "applying"
    && reconfigure.accountId === migration.targetId;
}

export async function advanceConversationMigration(
  conversationId: ViewerConversationId,
  registry: AgentRegistry = agentRegistry(),
  provider: SuccessorProviderPort | HistoryCopyPort = productionProvider(),
  options: MigrationCoordinatorOptions = {},
): Promise<RegistryConversation> {
  let conversation = registry.conversation(conversationId);
  if (!conversation?.migration) throw new Error("conversation has no migration");
  /* The registry never opens a migration for a Copilot or Antigravity
     conversation; the engine is narrowed here so every step below keeps the
     migration types. */
  const engine = conversation.engine;
  if (engine === "copilot" || engine === "antigravity") {
    throw new Error(`account migration does not cover ${engine === "copilot" ? "Copilot" : "Antigravity"} conversations`);
  }
  if (reconfigureOwnsMigration(conversation, options.reconfigureOperationId)) return conversation;
  let migration = conversation.migration;
  let assertSourceAuthority = () => {};
  if (migration.creditGuard) {
    const priorTargetCheck = options.authorizeTarget;
    const priorAssertion = options.assertCurrent;
    const assertCreditTarget = () => {
      const current = registry.conversation(conversationId);
      const source = current?.generations.find(generation => generation.id === migration.sourceGenerationId);
      if (!current || !source) throw new Error("paid-credit recovery source is unavailable");
      const selection = accountManager.resolveProjectSpawn(engine, {
        project: conversationProjectKey(current.projectOwnership, source.launchProfile),
        model: source.launchProfile.model, requestedId: migration.targetId, requireCapacity: true,
      });
      if (selection.kind !== "available" || selection.account.accountId !== migration.targetId) {
        throw new Error("paid-credit recovery target is no longer admissible");
      }
    };
    options = { ...options,
      assertCurrent: () => { priorAssertion?.(); assertCreditTarget(); },
      authorizeTarget: async () => { await priorTargetCheck?.(); assertCreditTarget(); },
    };
  }
  /* Every write that advances the switch waits for the lock off the loop and
     is correlated with the switch's operation (rule c). One the lock refused
     wrote nothing: the switch keeps its phase at its revision and the next
     pass repeats the step from there. */
  const advance = <T>(label: string, write: () => T) => offLoopOrBusy(registry, label, migration.operationId, write);
  if (migration.phase === "waiting-turn") {
    if (!successorCreationReady(conversation, registry)) return conversation;
    const waiting = conversation;
    try {
      conversation = await advance("migration.transition",
        () => registry.transitionConversationMigration(waiting.id, migration.revision, ["waiting-turn"], { phase: "requested" }));
    } catch (error) {
      if (isRegistryWriterBusyError(error)) return waiting;
      throw error;
    }
    migration = conversation.migration!;
  }
  if (migration.phase === "committed") {
    await finishMigratedWriter(registry, conversation);
    if (!options.deferBoardRepair) await repairCommittedBoardSuccessions(
      [conversation],
      registry,
      options.remapBoardPaths ?? remapDurableBoardPaths,
      options.transferBoardPathPlacements ?? transferDurableBoardPathPlacements,
    );
    return registry.conversation(conversation.id) ?? conversation;
  }
  if (migration.phase === "rolled-back" || migration.phase === "failed-recoverable") return conversation;
  const successorProvider = isCopyOnly(provider) ? copyAdapter(provider) : provider;
  let receipt: ProviderReceipt | null = migration.providerReceipt;
  let worker: string | null = null;
  try {
    if (receipt) worker = await recoverWorker(registry, conversation, null, migration.operationId);
    if (migration.providerReceipt) {
      receipt = migration.providerReceipt;
      const source = conversation.generations.find(generation => generation.id === migration.sourceGenerationId);
      if (engine === "codex" && source) assertSourceAuthority = captureCodexSourceAuthority(registry, conversation.id, source);
    } else {
      if (!successorCreationReady(conversation, registry)) return conversation;
      const creationFencePhase = migration.phase;
      const restoreCreationFence = async (current: RegistryConversation): Promise<RegistryConversation> => {
        const currentMigration = current.migration ?? migration;
        if (currentMigration.phase !== creationFencePhase
          && (currentMigration.phase === "preparing" || currentMigration.phase === "successor-starting")) {
          return advance("migration.transition", () => registry.transitionConversationMigration(
            current.id,
            currentMigration.revision,
            [currentMigration.phase],
            { phase: creationFencePhase },
          ));
        }
        return current;
      };
      let source = conversation.generations.find((generation) => generation.id === migration.sourceGenerationId)
        ?? conversation.generations.at(-1);
      if (!source) throw new Error("conversation has no source generation");
      if (!completeProviderTurnObservation(conversation, source, successorProvider.virtualSource === true, registry)) {
        /* Nothing to carry over and nothing that will ever appear: the move
           is cancelled through the ordinary rollback, which hands the held
           first message back to the account the launch was placed on. An
           applying reconfigure owns its own switch and ends it itself. */
        if (conversation.reconfigure?.status !== "applying"
          && sourceNeverStarted(registry, conversation, source)) {
          const neverStarted = conversation;
          return advance("migration.rollback", () => registry.rollbackConversationMigration(neverStarted.id, migration.revision));
        }
        return conversation;
      }
      if (migration.phase === "requested") {
        const requested = conversation;
        conversation = await advance("migration.transition",
          () => registry.transitionConversationMigration(requested.id, migration.revision, ["requested"], { phase: "preparing" }));
        migration = conversation.migration!;
      }
      if (migration.phase === "preparing") {
        const preparing = conversation;
        conversation = await advance("migration.transition",
          () => registry.transitionConversationMigration(preparing.id, migration.revision, ["preparing"], { phase: "successor-starting" }));
        migration = conversation.migration!;
      }
      conversation = registry.conversation(conversation.id) ?? conversation;
      migration = conversation.migration ?? migration;
      if (!successorCreationReady(conversation, registry)) return await restoreCreationFence(conversation);
      source = conversation.generations.find((generation) => generation.id === migration.sourceGenerationId)
        ?? conversation.generations.at(-1);
      if (!source) throw new Error("conversation has no source generation");
      if (!completeProviderTurnObservation(conversation, source, successorProvider.virtualSource === true, registry)) return await restoreCreationFence(conversation);
      if (!migration.successorLaunchProfile) {
        const starting = conversation;
        const startingSource = source;
        conversation = await advance("migration.transition", () => registry.transitionConversationMigration(
          starting.id,
          migration.revision,
          ["successor-starting"],
          { successorLaunchProfile: migrationSuccessorLaunchProfile(startingSource.launchProfile) },
        ));
        migration = conversation.migration!;
      }
      const conversationId = conversation.id;
      const creationOwner = { operationId: migration.operationId, revision: migration.revision };
      const successorSource = {
        ...source,
        launchProfile: migration.successorLaunchProfile!,
      };
      if (engine === "codex") assertSourceAuthority = captureCodexSourceAuthority(registry, conversationId, source);
      worker = await recoverWorker(registry, conversation, null, creationOwner.operationId, false, "reserve");
      const assertCreation = () => {
        assertWorkerCurrent(worker);
        options.assertCurrent?.();
        assertSourceAuthority();
        const current = registry.conversation(conversationId)?.migration;
        if (!current || current.operationId !== creationOwner.operationId || current.revision !== creationOwner.revision
          || current.phase !== "successor-starting" || current.targetId !== migration.targetId) {
          throw new SourceOwnershipChangedError();
        }
      };
      try {
        await authorizeMigrationTarget(options);
        assertCreation();
        if (worker) await recoverWorker(registry, conversation, null, creationOwner.operationId, false, { expected: worker });
      } catch (error) {
        await releaseUnclaimedWorker(worker);
        throw error;
      }
      assertCreation();
      receipt = await successorProvider.create({
        engine,
        operationId: creationOwner.operationId,
        conversationId,
        source: successorSource,
        targetAccountId: migration.targetId,
        assertCurrent: assertCreation,
        /* A path the lock refused throws before the provider goes on, so
           `create` fails busy and the next pass calls it again for the same
           operation, which returns the same successor. */
        async recordContinuityPath(pathname) {
          await offLoopOrBusy(registry, "migration.continuity", creationOwner.operationId,
            () => registry.recordMigrationContinuityPath(conversationId, pathname, creationOwner));
        },
      });
      if (receipt.operationId !== creationOwner.operationId) throw new Error("successor receipt operation does not match");
      const created = receipt;
      conversation = await offLoopOrBusy(registry, "migration.receipt", creationOwner.operationId,
        () => registry.persistMigrationProviderReceipt(conversationId, creationOwner.revision, creationOwner.operationId, created));
      migration = conversation.migration!;
      receipt = migration.providerReceipt ?? receipt;
    }
    const source = conversation.generations.find((generation) => generation.id === migration.sourceGenerationId)
      ?? conversation.generations.at(-1);
    if (!source) throw new Error("conversation has no source generation");
    const successorProfile = migration.successorLaunchProfile
      ?? migrationSuccessorLaunchProfile(source.launchProfile);
    if (!receipt || receipt.operationId !== migration.operationId) throw new Error("persisted successor receipt operation does not match");
    const publicationConversationId = conversation.id;
    const publicationReceipt = receipt;
    const publicationRevision = migration.revision;
    const publicationOperationId = migration.operationId;
    const assertPublication = () => {
      assertWorkerCurrent(worker);
      options.assertCurrent?.();
      assertSourceAuthority();
      const current = registry.conversation(publicationConversationId)?.migration;
      if (!current || current.phase !== "verifying" || current.revision !== publicationRevision
        || current.operationId !== publicationOperationId || !current.providerReceipt
        || !sameProviderReceiptOutcome(current.providerReceipt, publicationReceipt)) {
        throw new SourceOwnershipChangedError();
      }
    };
    await successorProvider.verify(receipt, { engine, targetAccountId: migration.targetId, launchProfile: successorProfile, assertCurrent: assertPublication });
    /* The provider hands this question to the native publisher and to the
       delivery controller's registration, which await the host and the
       journal between their own checks. So the target account is asked here
       too, at every one of those boundaries: a refusal stays, and is raised
       below into the recoverable failure, which discards the successor. */
    let publicationRefusal: { error: unknown } | null = null;
    const ownsPublication = async (): Promise<boolean> => {
      if (publicationRefusal) return false;
      if (options.ownsOperation && !await options.ownsOperation()) return false;
      const owner = registry.conversation(publicationConversationId);
      const ownerMigration = owner?.migration;
      if (!(owner
        && ownerMigration?.phase === "verifying"
        && ownerMigration.revision === publicationRevision
        && ownerMigration.operationId === publicationOperationId
        && ownerMigration.providerReceipt !== null
        && sameProviderReceiptOutcome(ownerMigration.providerReceipt, publicationReceipt))) return false;
      try {
        await authorizeMigrationTarget(options);
        assertPublication();
      } catch (error) {
        publicationRefusal = { error };
        return false;
      }
      return true;
    };
    const raisePublicationRefusal = (): void => {
      const refused = publicationRefusal as { error: unknown } | null;
      if (refused) throw refused.error;
    };
    let publishOwner = registry.conversation(publicationConversationId);
    if (!publishOwner || !await ownsPublication()) {
      raisePublicationRefusal();
      if (publishOwner) {
        if (!sameTargetReconfigureCanReuseSuccessor(publishOwner, publicationReceipt)) {
          await cleanupDiscardedSuccessor(successorProvider, publicationReceipt, publishOwner, registry);
        }
        if (!options.deferBoardRepair) await repairCommittedBoardSuccessions(
          [publishOwner],
          registry,
          options.remapBoardPaths ?? remapDurableBoardPaths,
          options.transferBoardPathPlacements ?? transferDurableBoardPathPlacements,
        );
      }
      return registry.conversation(publicationConversationId) ?? publishOwner ?? conversation;
    }
    await successorProvider.publishHost?.(publicationReceipt, {
      engine,
      conversationId: publicationConversationId,
      targetAccountId: migration.targetId,
      launchProfile: successorProfile,
      ownsOperation: ownsPublication,
      assertCurrent: assertPublication,
    });
    raisePublicationRefusal();
    publishOwner = registry.conversation(publicationConversationId);
    if (!publishOwner || !await ownsPublication()) {
      raisePublicationRefusal();
      if (publishOwner) {
        if (!sameTargetReconfigureCanReuseSuccessor(publishOwner, publicationReceipt)) {
          await cleanupDiscardedSuccessor(successorProvider, publicationReceipt, publishOwner, registry);
        }
        if (!options.deferBoardRepair) await repairCommittedBoardSuccessions(
          [publishOwner],
          registry,
          options.remapBoardPaths ?? remapDurableBoardPaths,
          options.transferBoardPathPlacements ?? transferDurableBoardPathPlacements,
        );
      }
      return registry.conversation(publicationConversationId) ?? publishOwner ?? conversation;
    }
    /* A commit the lock refused leaves the switch verifying and its held sends
       held; the next pass publishes again, idempotently per operation, and
       commits. */
    const targetId = migration.targetId;
    const committed = await offLoopOrBusy(registry, "migration.commit", publicationOperationId, () => { assertPublication(); return registry.commitSuccessor(publicationConversationId, {
      id: publicationReceipt.nativeId,
      path: publicationReceipt.path,
      accountId: targetId,
      launchProfile: successorProfile,
      historyHash: publicationReceipt.historyHash,
      host: publicationReceipt.host,
    }, publicationRevision, publicationOperationId, publicationReceipt); });
    await finishMigratedWriter(registry, committed);
    if (!options.deferBoardRepair) await repairCommittedBoardSuccessions(
      [committed],
      registry,
      options.remapBoardPaths ?? remapDurableBoardPaths,
      options.transferBoardPathPlacements ?? transferDurableBoardPathPlacements,
    );
    return registry.conversation(committed.id) ?? committed;
  } catch (error) {
    const latest = registry.conversation(conversation.id);
    if (error instanceof SourceOwnershipChangedError && latest) {
      await cleanupDiscardedSuccessor(successorProvider, receipt, latest, registry);
      return registry.conversation(latest.id) ?? latest;
    }
    if (error instanceof WorkerRecoveryHeld || error instanceof SuccessorPendingError) return latest ?? conversation;
    if (isRegistryWriterBusyError(error)) return latest ?? conversation;
    if (isStructuredDeliveryControllerUnavailable(error)) return latest ?? conversation;
    const durableReceipt = latest?.migration?.providerReceipt;
    // A provider receipt owns cleanup. An unknown fork may still return
    // one, even after rollback. Neither is proof of non-execution.
    const refused = !receipt && !durableReceipt && !(error instanceof CodexForkOutcomeUnknownError)
      && worker && conversationWorker(conversation.id)?.binding === migration.operationId ? worker : undefined;
    if (refused && latest?.migration?.phase === "rolled-back" && latest.migration.operationId === migration.operationId
      && latest.migration.revision === migration.revision) {
      const recorded = await advance("migration.refusal", () => registry.transitionConversationMigration(
        conversationId, migration.revision, ["rolled-back"], { retiredWorkerGrant: refused }));
      await releaseRetiredSuccessor(registry, recorded);
      return recorded;
    }
    const fencedByDurableReceipt = receipt !== null && durableReceipt !== null && durableReceipt !== undefined
      && !sameProviderReceiptOutcome(durableReceipt, receipt);
    if (latest && (
      !latest.migration
      || latest.migration.revision !== migration.revision
      || latest.migration.operationId !== migration.operationId
      || terminalMigrationPhase(latest.migration.phase)
      || fencedByDurableReceipt
    )) {
      await cleanupDiscardedSuccessor(successorProvider, receipt, latest, registry);
      if (!options.deferBoardRepair) await repairCommittedBoardSuccessions(
        [latest],
        registry,
        options.remapBoardPaths ?? remapDurableBoardPaths,
        options.transferBoardPathPlacements ?? transferDurableBoardPathPlacements,
      );
      return registry.conversation(latest.id) ?? latest;
    }
    console.warn("[account-migration] recoverable successor provider failure", {
      conversationId: conversation.id,
      engine,
      phase: migration.phase,
      targetAccountId: migration.targetId,
      error: safeProviderDiagnostic(error),
    });
    const safe = error instanceof CodexForkOutcomeUnknownError
      ? { message: "Codex fork outcome is awaiting recovery", code: "codex-fork-outcome-unknown" }
      : sanitizeProviderError(error);
    const failing = conversation;
    let failed: RegistryConversation;
    try {
      failed = await advance("migration.transition", () => registry.transitionConversationMigration(failing.id, migration.revision, ["requested", "preparing", "successor-starting", "verifying"], {
        phase: "failed-recoverable",
        error: safe.message,
        errorCode: safe.code,
        retiredWorkerGrant: refused,
      }));
    } catch (transitionError) {
      /* The lock refused the failure: a pass with no change, and the next one
         meets the provider failure again. */
      if (isRegistryWriterBusyError(transitionError)) return latest ?? conversation;
      throw transitionError;
    }
    if (refused) await releaseRetiredSuccessor(registry, failed);
    await cleanupDiscardedSuccessor(successorProvider, receipt, failed, registry);
    return failed;
  }
}

export async function drainHeldDeliveries(
  conversationId: ViewerConversationId,
  delivery: HeldDeliveryPort,
  registry: AgentRegistry = agentRegistry(),
  options: DrainHeldDeliveriesOptions = {},
): Promise<void> {
  const conversation = registry.conversation(conversationId);
  const current = conversation?.generations.at(-1);
  if (!conversation || !current) return;
  const candidates = registry.openDeliveries(conversationId, ["assigned", "delivery-uncertain"], { advance: true });
  if (options.orphanedDeliveryReason) {
    // Preflight exactly the page that can act, before even reconciling an
    // uncertain peer. A refused cancellation leaves this page without effects.
    for (const item of candidates) {
      if (item.state !== "assigned" || item.recoveryIntent === "reclaimed-host" || registry.hasDurableDeliveryOwner(item)) continue;
      if (!await offLoop(registry, "delivery.cancel", item.command.operationId,
        () => registry.terminalizeOrphanedHeldDelivery(item, options.orphanedDeliveryReason!(item)))) return;
    }
  }
  // Only a matching runtime receipt frees a still-uncertain predecessor.
  // This page's proof is discarded on exit and re-read after a restart.
  const admitted = conversation.migration?.phase === "rolled-back" || candidates.some(item => item.recoveryIntent === "reclaimed-host")
    ? new Set<string>() : undefined;
  let seatWait = false;
  await forEachCooperatively(candidates, async (item) => {
    const reconciling = item.state === "delivery-uncertain";
    if (reconciling && !delivery.reconcileUncertain) return;
    if (!reconciling && (item.state !== "assigned" || item.generationId !== current.id)) return;
    const operationId = item.command.operationId;
    if (seatWait && !reconciling) {
      delivery.wait?.({ delivery: item, registry, reason: "awaiting-orchestrator" });
      return;
    }
    if (item.payloadKind !== "text" && item.payloadKind !== "runtime-images") {
      /* Refused for the lock: it stays, and the next pass fails it. */
      await offLoop(registry, "delivery.settle", operationId,
        () => registry.recordDeliveryOutcome(item.id, "failed", "request-local delivery requires client retry"));
      return;
    }
    /* Nothing claimed and nothing read: the Viewer's pass, woken by the
       send's record, delivers or reconciles it. */
    if (delivery.actuates && !delivery.actuates()) return;
    // Do not spend the attempt budget polling a resume already in progress.
    // The original request or the next drain will claim it after publication.
    const operator = !reconciling && item.command.origin?.kind === "operator" && item.command.kind === "send";
    const note = ownedDeliveryProgressStore()?.getKeyed(operationId);
    let deadline = operator ? operatorResumeDeadline(note, item.createdAt) : null;
    const now = (options.now ?? Date.now)();
    if (deadline !== null && now >= deadline && await protectedOrphanWorking(operationId, registry))
      deadline = now + SEND_SETTLEMENT_WINDOW_MS;
    const expired = () => deadline !== null && (options.now ?? Date.now)() >= deadline;
    if (operator && !expired() && resumingHere(conversationId)) return;
    /* #1709: a claim and its delivery run in the conversation's actuation section, like every other actuator's.
       A send holding the section is not waited for here, so one slow send never delays this pass for other
       conversations: this delivery is left for the tick requested when the section frees. A later delivery of the
       same conversation cannot go first meanwhile, because its claim is refused while this one is assigned. */
    const attempt = await tryConversationActuation(conversationId, async (lease) => {
      lease.act(operationId);
      let claimed: HeldDelivery | null = item;
      if (!reconciling) {
        /* Waited for off the loop (rule c). A claim the lock refused claimed
           nothing: the reservation stays assigned for the next pass. */
        const claim = await offLoop(registry, "delivery.claim", operationId, () => {
          // Expire under the same writer as the claim. Preserve zero attempts
          // so the chat can verify non-delivery against the original row.
          // A previous claim requires the journal's evidence instead.
          if (expired()) {
            if (item.attempts !== 0) return null;
            const row = registry.heldDeliveryById(item.id);
            if (row?.state === "assigned" && row.generationId === current.id && row.command.operationId === operationId
              && row.createdAt === item.createdAt && row.attempts === 0)
              registry.recordDeliveryOutcome(item.id, "failed", SEND_LOST_REASON, "lost");
            return null;
          }
          return registry.beginDeliveryAttempt(item.id, current.id,
            options.orphanedDeliveryReason ? { expected: item, reason: options.orphanedDeliveryReason(item) } : undefined, admitted);
        });
        if (!claim) {
          delivery.wait?.({ delivery: item, registry, reason: "checking", detail: "the writer claim waited past its lock deadline" });
          return;
        }
        claimed = claim.value;
      }
      if (!claimed) return;
      const settled = claimed;
      const clientMessageId = settled.clientMessageId ?? `migration:${settled.id}`;
      try {
        const input = { delivery: settled, path: current.path, clientMessageId, lease,
          ...(admitted ? { onJournalAdmission: () => admitted.add(operationId) } : {}) };
        const outcome = reconciling
          ? await delivery.reconcileUncertain!(input)
          : await delivery.deliver(input);
        if (reconciling && outcome === "delivery-uncertain") return;
        if (typeof outcome === "object" && outcome.outcome === "rejected") {
          /* Not dispatched by this attempt: it ends with the payload's
             rejection, and an assigned send that never went out may be sent
             again. A reconciled one may have gone out earlier, so it proves
             nothing about that. Refused for the lock, it stays claimed, and
             the next pass reaches the same rejection before any command. */
          const cause = outcome.cause;
          await offLoop(registry, "delivery.reject", operationId,
            () => registry.recordDeliveryOutcome(settled.id, "failed", cause, reconciling ? undefined : "lost"));
          return;
        }
        if (outcome === "held" || typeof outcome === "object") {
          if (!reconciling) {
            /* A bare `held` is progress (a resume that just published, or a runtime
               host briefly out of reach), so only a deferral with a cause is bounded. */
            const priorDeferralCause = settled.error === "delivery started; recovery requires an explicit outcome"
              ? null
              : settled.error;
            seatWait = typeof outcome === "object" && outcome.orphanStop === true && outcome.waitReason === "awaiting-orchestrator";
            // The orphan wait belongs to progress. Leaving it as a failure
            // on the reservation would fail the successful resume's bare hold.
            const cause = seatWait ? null : priorDeferralCause ?? (typeof outcome === "object" ? outcome.cause : null);
            const lastProof = Date.parse(note?.orchestratorWaitAt ?? "");
            const failureDeadline = deadline ?? (Number.isFinite(lastProof) ? lastProof + SEND_SETTLEMENT_WINDOW_MS : null);
            const failure = cause ? unactuatedFailure(settled, cause, (options.now ?? Date.now)(), failureDeadline) : null;
            /* Either write refused for the lock leaves the send claimed and
               `delivery-uncertain`, reconciled under its original key (Note 1). */
            if (failure) await offLoop(registry, "delivery.settle", operationId, () => registry.recordDeliveryOutcome(settled.id, "failed", failure, "lost"));
            else {
              /* The orphan's grace (three minutes) outlasts twelve back-to-back
                 passes: counting each against the attempt limit failed sends
                 before the orphan could be stopped. A protected seat retries
                 under the stop guard until its turn ends. */
              const refund = typeof outcome === "object" && outcome.orphanStop === true;
              await offLoop(registry, "delivery.requeue", operationId,
                () => registry.requeueUnactuatedDelivery(settled.id, cause ?? undefined, refund, seatWait));
            }
          }
        }
        else await offLoop(registry, "delivery.settle", operationId,
          () => registry.recordDeliveryOutcome(settled.id, outcome, outcome === "failed" ? "delivery failed and remains recoverable" : null));
      } catch {
        /* A refused write leaves it `delivery-uncertain`, which the claim already made it. */
        await offLoop(registry, "delivery.settle", operationId,
          () => registry.recordDeliveryOutcome(settled.id, "delivery-uncertain", "delivery result is uncertain and remains recoverable"));
      }
    });
    if (!attempt.acquired) {
      delivery.wait?.({ delivery: item, registry, reason: "conversation-busy", observer: true });
      void attempt.released.then(() => requestAccountMigrationTick());
    }
  });
}

export interface ReconcileMigrationsOptions extends MigrationCoordinatorOptions {
  /** Whole-pass elapsed budget, including discovery, repairs and lane waits. */
  passBudgetMs?: number;
  /** How long one lane keeps the advancement permit ({@link ADVANCEMENT_LEASE_MS}). */
  advancementLeaseMs?: number;
  /** When the process serving this pass started (epoch ms). A reservation
      admitted before it predates the release now serving; one admitted after
      it was not left behind by an upgrade. */
  servingStartedAt?: number;
  /** Drain only what senders already admitted: claim and deliver assigned
      reservations in admission order, reconcile uncertain ones and cancel
      orphans. Release unstarted automatic switches holding mail on the source.
      Never create a successor or advance a switch.
      This is what a Viewer runs while automatic account migration is switched
      off, so an accepted send no sender went on to claim is still delivered. */
  deliveryOnly?: boolean;
}

const coordinatorProcess = process as typeof process & { __llvMigrationServingStartedAt?: number };
const SERVING_PROCESS_STARTED_AT = coordinatorProcess.__llvMigrationServingStartedAt
  ??= Date.now() - process.uptime() * 1_000;

/**
 * One coordinator pass (docs/design/delivery-progress-and-drain.md, B1).
 *
 * Every conversation with work gets its own lane, started and not awaited:
 * successor cleanups owed for it, reconciliation of an uncertain attempt,
 * orphan and rollback cancellations, advancement, and the drains after it, in
 * that order. The pass waits for its lanes until its budget, so one
 * conversation whose delivery or provider never answers delays no other's. A
 * lane that outlives the pass keeps its conversation; a later pass skips it
 * and the lane asks for another pass when it ends. Advancement holds the one
 * leased permit, so successors are still created one at a time while
 * providers answer.
 */
export async function reconcileMigrations(
  provider: SuccessorProviderPort,
  delivery: HeldDeliveryPort,
  registry: AgentRegistry = agentRegistry(),
  options: ReconcileMigrationsOptions = {},
): Promise<void> {
  const { passBudgetMs = HELD_DRAIN_PASS_BUDGET_MS, advancementLeaseMs = ADVANCEMENT_LEASE_MS,
    servingStartedAt = SERVING_PROCESS_STARTED_AT, deliveryOnly = false, ...coordinatorOptions } = options;
  /* Only a reservation admitted before this process started can be residue of
     an upgrade. One admitted since was orphaned here, by a host that never
     took it: saying "upgrade-era" about it sends the reader after a cause that
     did not happen. */
  const orphanedDeliveryReason = (item: HeldDelivery) => {
    const admittedAt = Date.parse(item.createdAt);
    return !Number.isFinite(admittedAt) || admittedAt < servingStartedAt
      ? `${MIGRATION_DELIVERY_CANCELLATION_PREFIX} its upgrade-era reservation has no durable owner evidence; send again to authorize a fresh delivery action`
      : `${MIGRATION_DELIVERY_CANCELLATION_PREFIX} no host owns its conversation and no launch is starting for it${item.generationId === null ? ", and it was never assigned to one" : ""}; send again to authorize a fresh delivery action`;
  };
  const deadline = performance.now() + Math.max(0, passBudgetMs);
  const remaining = () => Math.max(0, deadline - performance.now());
  if (!remaining()) return;
  const cursor = reconciliationCursor(registry);
  const cleanups = new Map<ViewerConversationId, RegistryFile["pendingSuccessorCleanups"][string][]>();
  const pendingDeliveries = new Set<ViewerConversationId>();
  const uncertainDeliveries = new Set<ViewerConversationId>();
  const currentlyAssignedDeliveries = new Set<ViewerConversationId>();
  // Keys are bounded before normalization or copies. Advance only past rows
  // actually handled; a budget stop leaves the remainder owed next pass.
  const page = async <C extends "heldDeliveries" | "conversations" | "pendingSuccessorCleanups" | "migrationIntents">(collection: C,
    visit: (row: RegistryFile[C][string]) => void, cursorKey: keyof typeof cursor.after = collection, repairs = false) => {
    if (!remaining()) return;
    const rows = registry.migrationWorkPage(collection, cursor.after[cursorKey], 64, repairs);
    let handled = 0;
    for (const [key, row] of rows) {
      if (!remaining()) break;
      visit(row);
      cursor.after[cursorKey] = key;
      handled++;
      await yieldToRuntime();
    }
    if (handled === rows.length && rows.length < 64) cursor.after[cursorKey] = "";
  };
  /* #1709: a parked switch leaves the conversation on its current generation, where sends are assigned and
     claimed in admission order. An assigned reservation no sender went on to claim would hold back every later
     send until the switch left the phase, so this pass delivers what is assigned to that generation, in order.
     Nothing uncertain is replayed: uncertain rows only reconcile. */
  const drainParkedSwitch = async (parked: RegistryConversation) => {
    const currentGeneration = parked.generations.at(-1)?.id;
    if (registry.openDeliveries(parked.id, ["assigned"]).some((item) => item.generationId === currentGeneration)) {
      await drainHeldDeliveries(parked.id, delivery, registry);
    }
  };
  /* Whether the conversation has delivery or switch work this pass. */
  const hasWork = (snapshotConversation: RegistryConversation): boolean => {
    // A keyed delivery read may assemble grant provenance across the registry.
    // Inventory already tells us which conversations need that read (#1983).
    const hasDelivery = pendingDeliveries.has(snapshotConversation.id);
    // A failed migration needs an explicit retry. While it remains parked, only
    // reconciliation of an uncertain prior actuation and delivery of what is
    // assigned to the current generation (#1709) can make progress; held
    // residue stays parked without a read.
    if (snapshotConversation.migration?.phase === "failed-recoverable"
      && !uncertainDeliveries.has(snapshotConversation.id)
      && !currentlyAssignedDeliveries.has(snapshotConversation.id)) return false;
    if (deliveryOnly) return hasDelivery;
    const activeMigration = snapshotConversation.migration !== null
      && !terminalMigrationPhase(snapshotConversation.migration.phase);
    return hasDelivery || activeMigration;
  };
  const drainConversation = async (snapshotConversation: RegistryConversation) => {
    let conversation = registry.conversation(snapshotConversation.id) ?? snapshotConversation;
    let drained = false;
    if (conversation.migration
      && conversation.migration.phase !== "committed"
      && conversation.migration.phase !== "rolled-back"
      && delivery.reconcileUncertain
      && registry.openDeliveries(conversation.id, ["delivery-uncertain"]).length > 0) {
      await drainHeldDeliveries(conversation.id, delivery, registry);
      drained = true;
      conversation = registry.conversation(conversation.id) ?? conversation;
    }
    if (!conversation.migration) {
      // Held reservations cannot actuate. Assigned candidates are checked
      // on the advancing actuator page inside the writer that claims them.
      for (const item of registry.openDeliveries(conversation.id, ["held"], { advance: true })) {
        if (!await offLoop(registry, "delivery.cancel", item.command.operationId,
          () => registry.terminalizeOrphanedHeldDelivery(item, orphanedDeliveryReason(item)))) return;
      }
      await drainHeldDeliveries(conversation.id, delivery, registry, { orphanedDeliveryReason });
      return;
    }
    if (conversation.migration.phase === "rolled-back") {
      /* Reconciliation can reach rolled-back residue before the hygiene sweep
         clears it. Apply the same latest-admission ownership fence here so an
         exact resend cannot be cancelled through its older reservation. */
      const intentId = conversation.migration.intentId;
      for (const item of registry.openDeliveries(conversation.id)) {
        if (item.state !== "held" && item.state !== "assigned" && item.state !== "delivery-uncertain") continue;
        if (!await offLoop(registry, "delivery.cancel", item.command.operationId, () => registry.terminalizeRolledBackMigrationDelivery(
          item.id,
          intentId,
          "delivery cancelled because its owning account migration was rolled back; send again to authorize a fresh delivery action",
        ))) return;
      }
      if (registry.openDeliveries(conversation.id, ["assigned", "delivery-uncertain"]).some((item) =>
        item.state === "assigned"
        || (item.state === "delivery-uncertain" && delivery.reconcileUncertain))) {
        await drainHeldDeliveries(conversation.id, delivery, registry);
      }
      return;
    }
    if (conversation.migration.phase === "committed") {
      if (registry.openDeliveries(conversation.id, ["assigned", "delivery-uncertain"]).some((item) =>
        item.state === "assigned"
        || (item.state === "delivery-uncertain" && delivery.reconcileUncertain))) {
        await drainHeldDeliveries(conversation.id, delivery, registry);
      }
      return;
    }
    if (conversation.migration.phase === "failed-recoverable") {
      if (!drained) await drainParkedSwitch(conversation);
      return;
    }
    const migration = conversation.migration;
    if (deliveryOnly) {
      // No controller will advance a lazy routing switch. A manual switch
      // or a successor already in progress retains its own authority.
      if (migration.phase !== "waiting-turn" && migration.phase !== "requested") return;
      const id = conversation.id;
      if (!registry.openDeliveries(id, ["held"]).some(row => row.fencedBy === migration.operationId)) return;
      const released = await offLoop(registry, "migration.release-held", migration.operationId, () =>
        registry.releaseUnadvancedSwitch(id, migration, SEND_LOST_REASON, structuredEntryTurnReleased));
      if (released?.value) await drainHeldDeliveries(id, delivery, registry);
      return;
    }
    const source = conversation.generations.find((generation) => generation.id === migration.sourceGenerationId)
      ?? conversation.generations.at(-1);
    if (source?.accountId === null && !migration.providerReceipt) {
      /* Refused for the lock: the migration stays as it was for the next pass. */
      await offLoop(registry, "migration.rollback", migration.operationId,
        () => registry.rollbackConversationMigration(conversation.id, migration.revision));
      return;
    }
    const advanced = await withAdvancementPermit(advancementLeaseMs,
      () => advanceConversationMigration(conversation.id, registry, provider, { ...coordinatorOptions, deferBoardRepair: true }));
    if ((advanced.migration?.phase === "committed" || advanced.migration?.phase === "rolled-back")
      && registry.openDeliveries(advanced.id, ["assigned", "delivery-uncertain"]).some((item) =>
        item.state === "assigned"
        || (item.state === "delivery-uncertain" && delivery.reconcileUncertain))) {
      await drainHeldDeliveries(advanced.id, delivery, registry);
    }
    if (!drained && advanced.migration?.phase === "failed-recoverable") await drainParkedSwitch(advanced);
  };
  const lane = async (snapshotConversation: RegistryConversation, owed: RegistryFile["pendingSuccessorCleanups"][string][], work: boolean) => {
    if (deliveryOnly) {
      if (work) await drainConversation(snapshotConversation);
      return;
    }
    for (const pending of owed) {
      const owner = registry.conversation(pending.conversationId);
      if (owner) await cleanupDiscardedSuccessor(provider, pending.receipt, owner, registry);
    }
    if (snapshotConversation.migration?.phase === "committed") {
      const current = registry.conversation(snapshotConversation.id);
      if (current) await finishMigratedWriter(registry, current);
    }
    if (work) await drainConversation(snapshotConversation);
  };
  const lanes: Promise<void>[] = [];
  const start = (conversationId: ViewerConversationId, run: () => Promise<void>) => {
    const running = migrationLane(conversationId);
    if (running) {
      /* The conversation is its lane's until that lane ends: its other
         assigned sends say so, and the acting one keeps its own record. */
      running.rerun = true;
      for (const item of registry.openDeliveries(conversationId)) {
        if (item.state === "assigned") delivery.wait?.({ delivery: item, registry, reason: "conversation-busy", observer: true });
      }
      return;
    }
    lanes.push(startMigrationLane(conversationId, async () => {
      try {
        await run();
      } catch (error) {
        if (!isRegistryWriterBusyError(error)) {
          console.error("[account-migration] conversation lane failed", { conversationId, error: safeProviderDiagnostic(error) });
        }
      }
    }, (ended) => {
      // Recent completions get prompt repair, even when the retained-history
      // repair cursor is elsewhere. Eviction falls back to durable markers.
      if (cursor.repairIds.size >= 256) cursor.repairIds.delete(cursor.repairIds.values().next().value!);
      cursor.repairIds.add(conversationId);
      if (ended.rerun || ended.outlived) requestAccountMigrationTick();
    }));
  };
  const selected = new Set<ViewerConversationId>();
  const select = (conversation: RegistryConversation, owed = cleanups.get(conversation.id) ?? []) => {
    if (selected.has(conversation.id)) return;
    const work = hasWork(conversation);
    // Committed rows also owe idempotent board repairs after a crash.
    if (work || (!deliveryOnly && (owed.length || conversation.migration?.phase === "committed"))) {
      selected.add(conversation.id);
      start(conversation.id, () => lane(conversation, owed, work));
    }
  };
  const cleanupStart = cursor.after.pendingSuccessorCleanups;
  if (!deliveryOnly) await page("pendingSuccessorCleanups", pending => {
    const id = registry.canonicalConversationId(pending.conversationId);
    cleanups.set(id, [...cleanups.get(id) ?? [], pending]);
  });
  await page("heldDeliveries", item => {
    if (item.state === "delivery-uncertain" && !delivery.reconcileUncertain) return;
    const id = registry.canonicalConversationId(item.conversationId);
    if (item.state === "held" && registry.conversationMigrationPhase(id) === "failed-recoverable") return;
    const conversation = registry.conversation(id);
    if (!conversation) return;
    pendingDeliveries.add(id);
    if (item.state === "delivery-uncertain") uncertainDeliveries.add(id);
    if (item.state === "assigned" && item.generationId === conversation.generations.at(-1)?.id) currentlyAssignedDeliveries.add(id);
    select(conversation);
  });
  if (!deliveryOnly) await page("conversations", conversation => { select(conversation); });
  for (const [id, owed] of cleanups) {
    if (!remaining()) { cursor.after.pendingSuccessorCleanups = cleanupStart; break; }
    const conversation = registry.conversation(id);
    if (conversation) select(conversation, owed);
  }
  if (!cursor.repair && !deliveryOnly) for (const id of [...cursor.repairIds].slice(0, 64)) {
    if (!remaining()) break;
    const conversation = registry.conversation(id);
    if (conversation?.migration?.phase === "committed") select(conversation);
    else cursor.repairIds.delete(id);
  }
  // Historical committed migrations have a separate cursor, so repair scans
  // cannot delay a newly requested migration behind retained completions.
  if (!cursor.repair && !deliveryOnly) await page("conversations", conversation => { select(conversation); }, "repairs", true);
  const wait = async (work: Promise<void>[]) => {
    if (!work.length) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([Promise.allSettled(work), new Promise<void>(resolve => { timer = setTimeout(resolve, remaining()); })]);
    } finally { if (timer) clearTimeout(timer); }
  };
  await wait(lanes);
  for (const id of selected) {
    const running = migrationLane(id);
    if (running) running.outlived = true;
  }
  if (deliveryOnly) return;
  // Repair related aliases together. Parallel per-conversation remaps can
  // choose different provisional roots and displace each other's cards.
  if (remaining() && !cursor.repair) {
    const repairs = [...selected].flatMap(id => {
      const current = registry.conversation(id);
      return current?.migration?.phase === "committed" ? [current] : [];
    });
    const repair = repairCommittedBoardSuccessions(repairs, registry,
      coordinatorOptions.remapBoardPaths ?? remapDurableBoardPaths,
      coordinatorOptions.transferBoardPathPlacements ?? transferDurableBoardPathPlacements)
      .then(() => {
        for (const repaired of repairs) {
          const current = registry.conversation(repaired.id);
          if (!current || !boardRepairPlan(current)) cursor.repairIds.delete(repaired.id);
        }
      })
      .catch(error => { console.error("[account-migration] board repair failed", safeProviderDiagnostic(error)); })
      .finally(() => { cursor.repair = null; if (!remaining()) requestAccountMigrationTick(); });
    cursor.repair = repair;
    // Observe a refused write even if the whole-pass deadline stops waiting.
    await wait([repair]);
  }
  const endings: Promise<void>[] = [];
  await page("migrationIntents", intent => {
    if (cursor.intents.has(intent.id)) return;
    cursor.intents.add(intent.id);
    const ending = offLoop(registry, "migration.intent", null,
      () => registry.completeSettledMigrationIntent(intent.id, new Date(Date.now() + AUTO_BALANCE_COOLDOWN_MS).toISOString()))
      .then(() => undefined).catch(error => {
        if (!isRegistryWriterBusyError(error)) console.error("[account-migration] intent completion failed", safeProviderDiagnostic(error));
      }).finally(() => {
        cursor.intents.delete(intent.id);
        if (!remaining()) requestAccountMigrationTick();
      });
    endings.push(ending);
  });
  await wait(endings);
}

export function deliveryFence(conversation: RegistryConversation): "deliver" | "held" | "recoverable" {
  if (!conversation.migration) return "deliver";
  if (["waiting-turn", "requested", "preparing", "successor-starting", "verifying"].includes(conversation.migration.phase)) return "held";
  if (conversation.migration.phase === "failed-recoverable") return "recoverable";
  return "deliver";
}
