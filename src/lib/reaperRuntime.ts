import { retirementDiagnostics, retirementSampleSequence } from "@/lib/agent/registryArchiveRetirement";
import { registryLivenessRows, registryRowProjection, registryRowsMatching, type RegistryRowProjector } from "@/lib/agent/sqliteRegistryStore";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  entryIsLive,
  identityAlive,
  livenessProbe,
  receiptIsLive,
  staleUndeliverableHeldDeliveryIds,
  uncertainDeliveryPastGrace,
  type AccountLivenessOptions,
  type LivenessProbe,
} from "@/lib/agent/accountLiveness";
import { agentRegistry, type AgentRegistry, type RegistryConversation, type RegistryFile } from "@/lib/agent/registry";
import { statePath } from "@/lib/configDir";
import { forEachCooperatively, yieldToRuntime } from "@/lib/cooperative";
import { loadFlows } from "@/lib/flows/store";
import type { Flow } from "@/lib/flows/types";
import {
  MIGRATION_INTENT_PROGRESS_TIMEOUT_MS,
  migrationIntentIsStale,
  migrationIntentLastProgressAt,
  ROLLED_BACK_MIGRATION_DELIVERY_REASON,
} from "@/lib/accounts/migration/intentLiveness";
import { procBackend } from "@/lib/proc";
import { processIdentityStatus } from "@/lib/processIdentity";
import { readReaperEvidence, recordReaperEvidence, type ReaperEvidence } from "@/lib/reaperState";
import { FileTransactionBusyError } from "@/lib/state/fileTransaction";
import { readJsonCache, writeJsonDurably } from "@/lib/state/durableJson";
import { runtimeHostClient } from "@/lib/runtime/client";
import { readEvidenceWithin } from "@/lib/runtime/evidence";
import { readTranscriptCutEvidence } from "@/lib/runtime/liveness";
import { reconcileDeadStructuredRegistryHostsOffLoop } from "@/lib/runtime/registry";
import { terminalizeStaleStructuredSpawns } from "@/lib/runtime/structuredSpawn";
import { isNativeCodexSubagentTranscript } from "@/lib/scanner/codexNative";
import { inventoryCatalogPages } from "@/lib/scanner/inventoryCatalog";
import { scanUserAuthoredMessagesCooperatively } from "@/lib/session/reader";
import type { FileEntry } from "@/lib/types";

import {
  evaluateReaper,
  runEvaluatedReaper,
  type HeadlessReviewerProcess,
  type ReaperAgentReport,
  type ReaperInput,
  type ReaperJournalRecord,
  type ReaperReport,
} from "./reaper";

/* Authorship proof budgets for one controller cycle (#287). */
const AUTHORSHIP_PATH_PASS_BYTES = 4 * 1024 * 1024;
const AUTHORSHIP_CYCLE_BUDGET_BYTES = 32 * 1024 * 1024;

const REPORT_FILE = () => statePath("reaper-report.json");
const JOURNAL_FILE = () => statePath("reaper-journal.ndjson");
const ROTATE_BYTES = 4 * 1024 * 1024;

function viewerFlowMessageAllowance(flows: Flow[], pathname: string): number {
  let count = 0;
  for (const flow of flows) {
    if (flow.kickoffDelivery?.path === pathname) count += 1;
    count += flow.rounds.filter((round) => round.relayDelivery?.path === pathname).length;
  }
  return count;
}

/* A HEADLESS reviewer is launched straight through the CLI (startHeadlessReview),
   not a Viewer spawn receipt, so its automated review instruction lands in the
   transcript as one user-role message that no launch/delivery allowance covers.
   Left uncounted, that single automated prompt would mark every finished headless
   reviewer owner-authored and pin it forever — the exact opposite of the
   immediate reviewer collapse #112 exists for. Grant the round's reviewer
   transcript one allowance for that startup prompt; a genuine owner message on
   top is the second and still trips the exemption.

   PANE reviewers are excluded: they launch through `spawnAgentWithPrompt`, whose
   completed worker receipt already grants the launch allowance via
   `hasViewerWorkerLaunchPrompt`. Adding a second allowance would let a pane
   reviewer carrying one automated prompt AND one genuine owner follow-up scan
   clean, collapsing an owner-touched card — a hard-constraint violation.

   The allowance is granted only with DETERMINISTIC launch provenance: the
   round's reviewer transcript basename must contain the round's own sessionId
   (claude pre-chooses it at spawn, codex reports it in the first event). A
   reviewerPath claimed by the same-CWD/latest-mtime heuristic
   (`maybeClaimReviewerPathByHeuristic`) can misattribute an owner-created
   transcript; discounting there would eat that owner's first genuine message.
   Absent/mismatched sessionId → no allowance → the automated prompt counts and
   the path stays protected (the safe side). */
function viewerReviewerLaunchAllowance(flows: Flow[], pathname: string): number {
  for (const flow of flows) {
    if (flow.reviewerMode !== "headless") continue;
    for (const round of flow.rounds) {
      if (round.reviewerPath !== pathname || !round.sessionId) continue;
      if (path.basename(pathname).includes(round.sessionId)) return 1;
    }
  }
  return 0;
}

/* A native subagent (a Claude `agent-*` session, or a Codex thread with a
   parent_thread_id) is spawned by its parent AGENT, not the owner, and its first
   turn is the parent's automated assignment — serialized as a user-role message
   with no Viewer receipt or flow delivery to cover it. Left uncounted, that one
   automated prompt marks every agent-spawned subtask owner-authored and pins it
   forever, so the spawned workers #112 targets never collapse. Provenance is
   deterministic from the scan entry (the `subagent` kind / native codex parent),
   so grant exactly one allowance for the assignment; a genuine owner message on
   top is the second and still trips the exemption. */
function viewerNativeSubagentAllowance(file: FileEntry | undefined): number {
  if (!file) return 0;
  if (file.root === "claude-projects" && file.kind === "subagent") return 1;
  if (file.root === "codex-sessions" && file.engine === "codex" && isNativeCodexSubagentTranscript(file.path, file.size)) return 1;
  return 0;
}

async function authorshipEvidence(
  registry: AgentRegistry,
  flows: Flow[],
  files: FileEntry[],
  prior: ReaperEvidence,
  authorshipReadBudget = { remaining: AUTHORSHIP_CYCLE_BUDGET_BYTES },
): Promise<{
  userAuthoredPaths: Set<string>;
  unverifiedPaths: Set<string>;
  /* Path → observed transcript mtime (seconds) for every transcript scanned to
     completion and found NOT owner-authored. This is the path-scoped freshness
     the board needs to clear `authorshipUnverified` without falsely certifying
     an unscanned worker (issue #112). */
  verifiedCleanAt: Map<string, number>;
}> {
  /* Human authorship is sticky by contract. Re-reading a path after it has
     already crossed the owner-message threshold cannot change that verdict;
     it only burns through the full transcript again because authored paths do
     not receive a clean `scannedAt` stamp. The durable evidence answers for
     them, so every later controller cycle skips those files. `userAuthoredPaths`
     collects the paths this pass newly proves. */
  const userAuthoredPaths = new Set<string>();
  const unverifiedPaths = new Set<string>();
  const verifiedCleanAt = new Map<string, number>();
  /* Authorship scanning covers every quiet claude/codex transcript the scan
     sees: a finished headless reviewer is a detached process and an exited
     worker has no host at all, and without a clean stamp the board would pin
     them unverified forever (#112). A live file is skipped: it is board-exempt
     regardless and its mtime advances every write, so scanning it would churn
     without ever producing a usable stamp. */
  const fileByPath = new Map<string, FileEntry>();
  const targets = new Map<string, "claude" | "codex" | "copilot">();
  await forEachCooperatively(files, (file) => {
    fileByPath.set(file.path, file);
  });
  await forEachCooperatively(files, (file) => {
    if (file.engine !== "claude" && file.engine !== "codex" && file.engine !== "copilot") return;
    if (file.activity === "live") return;
    if (prior.authored(file.path)) return;
    /* Already clean-stamped at or past the current mtime — no need to re-scan;
       the persisted stamp still stands (the caller keeps prior state entries). */
    const stamp = prior.scannedAt(file.path);
    if (stamp !== undefined && stamp >= file.mtime) return;
    targets.set(file.path, file.engine);
  });
  /* Hard byte budgets (#287): one multi-gigabyte ownerless transcript may
     consume at most AUTHORSHIP_PATH_PASS_BYTES per controller cycle, and all
     authorship proofs together at most AUTHORSHIP_CYCLE_BUDGET_BYTES. An
     exhausted pass returns incomplete, the path stays protected as
     unverified, and the resumable checkpoint continues in the next cycle. */
  await forEachCooperatively([...targets], async ([pathname, engine]) => {
    if (userAuthoredPaths.has(pathname) || unverifiedPaths.has(pathname)) return;
    const viewerMessageAllowance = (registry.hasViewerWorkerLaunchPrompt(pathname) ? 1 : 0)
      + viewerFlowMessageAllowance(flows, pathname)
      + viewerReviewerLaunchAllowance(flows, pathname)
      + viewerNativeSubagentAllowance(fileByPath.get(pathname));
    /* Stamp the mtime BEFORE reading: a transcript that grows during the scan
       ends up with a newer on-disk mtime than we record, so the board re-pins it
       as unverified until the next cycle rather than certifying content the
       reaper never saw. */
    let observedMtime: number | null = null;
    try {
      observedMtime = fs.statSync(pathname).mtimeMs / 1000;
    } catch {
      unverifiedPaths.add(pathname);
      return;
    }
    const scan = await scanUserAuthoredMessagesCooperatively(pathname, engine, viewerMessageAllowance + 1, {
      resume: true,
      maxBytes: AUTHORSHIP_PATH_PASS_BYTES,
      budget: authorshipReadBudget,
    });
    if (scan.count > viewerMessageAllowance) userAuthoredPaths.add(pathname);
    else if (!scan.complete) unverifiedPaths.add(pathname);
    else verifiedCleanAt.set(pathname, observedMtime);
  });
  return { userAuthoredPaths, unverifiedPaths, verifiedCleanAt };
}

function appendJournal(record: ReaperJournalRecord): void {
  const filename = JOURNAL_FILE();
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  try {
    if (fs.statSync(filename).size > ROTATE_BYTES) fs.renameSync(filename, `${filename}.1`);
  } catch { /* first write */ }
  fs.appendFileSync(filename, JSON.stringify(record) + "\n", { encoding: "utf8", mode: 0o600 });
}

/** What one reaper cycle proved, over the durable evidence: a later pass in
    the same cycle (an actuation re-evaluates) skips those paths even when the
    write below could not commit. */
interface CycleEvidence {
  authored: Set<string>;
  scanned: Map<string, number>;
}

function cycleEvidence(cycle: CycleEvidence, files?: FileEntry[]): ReaperEvidence {
  const durable = readReaperEvidence(files?.map(file => file.path));
  return {
    authored: (pathname) => cycle.authored.has(pathname) || durable.authored(pathname),
    scannedAt: (pathname) => cycle.scanned.get(pathname) ?? durable.scannedAt(pathname),
  };
}

async function refreshAuthorship(
  registry: AgentRegistry,
  flows: Flow[],
  files: FileEntry[],
  cycle: CycleEvidence,
  budget?: { remaining: number },
): Promise<void> {
  if (!files.length) return;
  const prior = cycleEvidence(cycle, budget ? files : undefined);
  const authorship = await authorshipEvidence(registry, flows, files, prior, budget);
  /* Only what changed is written: a path newly proven owner-authored, and a
     clean stamp that moved. A cycle that proves nothing new writes nothing. */
  const authored = [...authorship.userAuthoredPaths].filter((pathname) => !prior.authored(pathname));
  const scanned = [...authorship.verifiedCleanAt].filter(([pathname, observedMtime]) => prior.scannedAt(pathname) !== observedMtime);
  for (const pathname of authored) cycle.authored.add(pathname);
  for (const [pathname, observedMtime] of scanned) cycle.scanned.set(pathname, observedMtime);
  try {
    recordReaperEvidence({ authored, scanned });
  } catch (error) {
    /* Evaluation does not read the evidence; the board does. A busy store
       keeps this cycle's proofs in memory, and the next cycle proves and
       writes them again. */
    if (!(error instanceof FileTransactionBusyError)) throw error;
    console.warn("[reaper] authorship evidence not saved this cycle:", error.message);
  }
}

async function makeInput(
  registry: AgentRegistry,
  files: FileEntry[],
  cycle: CycleEvidence,
  now: number,
  overrides: ReaperActuationOverrides = {},
): Promise<ReaperInput> {
  const flows = (overrides.loadFlows ?? loadFlows)();
  await refreshAuthorship(registry, flows, files, cycle);
  return {
    now,
    reviewerProcesses: observeHeadlessReviewers(flows, overrides),
    flows,
    enabled: process.env.LLV_REAPER_ENABLED === "1",
  };
}

function observeHeadlessReviewers(flows: Flow[], overrides: ReaperActuationOverrides): HeadlessReviewerProcess[] {
  const pidAlive = overrides.pidAlive ?? ((pid: number) => procBackend.pidAlive(pid));
  const processIdentity = overrides.processIdentity ?? ((pid: number) => procBackend.processIdentity(pid));
  const processes: HeadlessReviewerProcess[] = [];
  for (const flow of flows) {
    if (flow.reviewerMode !== "headless") continue;
    for (const round of flow.rounds) {
      const pid = round.reviewerPid ?? null;
      const identity = round.reviewerIdentity ?? null;
      if (!pid || !identity || !pidAlive(pid) || processIdentity(pid) !== identity) continue;
      processes.push({ flowId: flow.id, round: round.n, pid, identity, path: round.reviewerPath });
    }
  }
  return processes;
}

interface HeadlessReviewerKillDeps {
  pidAlive(pid: number): boolean;
  processIdentity(pid: number): string | null;
  signal(pid: number, signal: NodeJS.Signals): void;
  sleep(milliseconds: number): Promise<void>;
  maxVerifyAttempts: number;
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    process.kill(pid, signal);
  }
}

export async function killHeadlessReviewerIfMatches(
  expected: { pid: number; identity: string },
  overrides: Partial<HeadlessReviewerKillDeps> = {},
): Promise<boolean> {
  const deps: HeadlessReviewerKillDeps = {
    pidAlive: (pid) => procBackend.pidAlive(pid),
    processIdentity: (pid) => procBackend.processIdentity(pid),
    signal: signalProcessGroup,
    sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
    maxVerifyAttempts: 20,
    ...overrides,
  };
  const gone = () => !deps.pidAlive(expected.pid) || deps.processIdentity(expected.pid) !== expected.identity;
  if (gone()) return false;
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    try {
      deps.signal(expected.pid, signal);
    } catch {
      if (gone()) return true;
      return false;
    }
    for (let attempt = 0; attempt < deps.maxVerifyAttempts; attempt += 1) {
      if (gone()) return true;
      if (attempt + 1 < deps.maxVerifyAttempts) await deps.sleep(25);
    }
  }
  return false;
}

async function actuateCandidate(
  registry: AgentRegistry,
  files: FileEntry[],
  cycle: CycleEvidence,
  agent: ReaperAgentReport,
  overrides: ReaperActuationOverrides = {},
): Promise<boolean> {
  if (agent.targetKind !== "process" || !agent.flowId || agent.round === null || !agent.processIdentity) return false;
  const current = evaluateReaper(await makeInput(registry, files, cycle, (overrides.now ?? Date.now)(), overrides));
  const candidate = current.agents.find((item) => item.targetKind === "process"
    && item.flowId === agent.flowId
    && item.round === agent.round
    && item.agentPid === agent.agentPid
    && item.processIdentity === agent.processIdentity);
  if (!candidate?.eligible) return false;
  return (overrides.killProcess ?? killHeadlessReviewerIfMatches)({ pid: agent.agentPid, identity: agent.processIdentity });
}

export interface ReaperActuationOverrides {
  loadFlows?: typeof loadFlows;
  pidAlive?: (pid: number) => boolean;
  processIdentity?: (pid: number) => string | null;
  killProcess?: typeof killHeadlessReviewerIfMatches;
  now?: () => number;
  runtimeClient?: typeof runtimeHostClient;
  terminalizeStaleSpawns?: typeof terminalizeStaleStructuredSpawns;
}

/** Generalizes the issue #652 terminal convergence path. It retains the
    settled-migration predicate for uncertain attempts and also stops an intent
    whose progress bound expired or whose requested delivery lost its source
    owner. Every affected reservation becomes a durable failed record with an
    actionable cancellation reason. */
function migrationSourceHasLiveOwner(
  snapshot: RegistryFile,
  conversation: RegistryConversation,
  probe: LivenessProbe,
  registry?: AgentRegistry,
): boolean {
  const migration = conversation.migration;
  if (!migration) return false;
  const source = conversation.generations.find((generation) => generation.id === migration.sourceGenerationId);
  if (!source) return false;
  if (identityAlive(source.host?.tmuxHost?.agent, probe)) return true;
  if (registry) return registry.reaperHasLiveEntry(source.path, conversation.engine, probe)
    || registry.reaperHasLiveReceipt(conversation.id, probe, conversation.engine);
  if (Object.values(snapshot.entries).some((entry) =>
    entry.key.engine === conversation.engine
    && entry.artifactPath === source.path
    && entryIsLive(entry, probe))) return true;
  return registryRowsMatching(snapshot, "receipts", "conversationId", conversation.id).some((receipt) =>
    receipt.engine === conversation.engine
    && receipt.conversationId === conversation.id
    && receiptIsLive(snapshot, receipt, probe));
}

/** A waiting-turn marker alone can outlive the turn. Protect current work,
 * keeping the native entry lookup keyed to the migration's source generation. */
function migrationSourceIsWorking(snapshot: RegistryFile, conversation: RegistryConversation, probe: LivenessProbe,
  registry?: AgentRegistry): boolean {
  const source = conversation.generations.find(generation => generation.id === conversation.migration?.sourceGenerationId);
  if (!source) return false;
  const entry = snapshot.entries[`${conversation.engine}:${source.id}`];
  const busy = conversation.turn.state === "busy";
  if (!busy && !entry?.structuredHost?.activeTurnRef) return false;
  if (entry?.artifactPath === source.path && entryIsLive(entry, probe)) return true;
  if (!busy) return false;
  if (identityAlive(source.host?.tmuxHost?.agent, probe)) return true;
  if (registry) return registry.reaperHasLiveReceipt(conversation.id, probe, conversation.engine);
  return registryRowsMatching(snapshot, "receipts", "conversationId", conversation.id).some(receipt =>
    receipt.engine === conversation.engine && receiptIsLive(snapshot, receipt, probe));
}

/** Native work can precede the registry checkpoint. Bind that read to the
 * migration's source owner and artifact, including replacement at the same path.
 * The writer compares versions only; it never parses a transcript under lock. */
function migrationSourceObservation(snapshot: RegistryFile, conversation: RegistryConversation): string {
  const source = conversation.generations.find(generation => generation.id === conversation.migration?.sourceGenerationId);
  const entry = source ? snapshot.entries[`${conversation.engine}:${source.id}`] : null;
  let version = "absent";
  if (source) {
    try {
      const stat = fs.statSync(source.path, { bigint: true, throwIfNoEntry: false });
      if (stat) version = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
    } catch { version = "unreadable"; }
  }
  return JSON.stringify([conversation.engine, conversation.migration, conversation.turn, source, entry, version]);
}

async function migrationSourceHasNativeWork(snapshot: RegistryFile, conversation: RegistryConversation, now: number): Promise<boolean> {
  const engine = conversation.engine;
  const source = conversation.generations.find(generation => generation.id === conversation.migration?.sourceGenerationId);
  const entry = source ? snapshot.entries[`${conversation.engine}:${source.id}`] : null;
  if (!source || entry?.artifactPath !== source.path || entry.status === "dead"
    || !entry.structuredHost?.process || processIdentityStatus(entry.structuredHost.process) !== "alive"
    || (engine !== "claude" && engine !== "codex")) return false;
  const evidence = await readEvidenceWithin(() => readTranscriptCutEvidence(engine, source.path),
    10_000, "migration source turn evidence is unavailable");
  return evidence.readable && evidence.value.verified && evidence.value.turn === "busy"
    && evidence.value.lastWork !== null && evidence.value.lastWork.at <= now
    && processIdentityStatus(entry.structuredHost.process) === "alive";
}

/* The hygiene pass needs two identity fields of every conversation and held
   delivery. Read through a projection, an archived row is parsed once for the
   life of the store; enumerating the rows themselves parsed the whole archive
   again for every migration intent on every pass. */
const MIGRATION_OWNERSHIP: RegistryRowProjector<"conversations", { id: RegistryConversation["id"]; intentId: string } | null> = {
  id: "reaper-migration-ownership-v1", collection: "conversations",
  project: conversation => conversation.migration ? { id: conversation.id, intentId: conversation.migration.intentId } : null,
};
const UNSETTLED_DELIVERIES: RegistryRowProjector<"heldDeliveries", { id: string; conversationId: string } | null> = {
  id: "reaper-unsettled-deliveries-v1", collection: "heldDeliveries",
  project: delivery => ["held", "assigned", "delivery-uncertain"].includes(delivery.state)
    ? { id: delivery.id, conversationId: delivery.conversationId } : null,
};

/** One reading of who owns what, shared by every intent of a hygiene pass. */
function migrationHygieneIndex(snapshot: RegistryFile): {
  ownedBy: (intentId: string) => RegistryConversation[];
  unsettledDeliveryIds: (conversationIds: ReadonlySet<string>) => string[];
} {
  const ownedIds = new Map<string, RegistryConversation["id"][]>();
  for (const [, owned] of registryRowProjection(snapshot, MIGRATION_OWNERSHIP)) {
    if (!owned) continue;
    const ids = ownedIds.get(owned.intentId);
    if (ids) ids.push(owned.id); else ownedIds.set(owned.intentId, [owned.id]);
  }
  const unsettled = registryRowProjection(snapshot, UNSETTLED_DELIVERIES)
    .flatMap(([, delivery]) => delivery ? [delivery] : []);
  return {
    ownedBy: (intentId) => (ownedIds.get(intentId) ?? [])
      .flatMap((id) => { const conversation = snapshot.conversations[id]; return conversation ? [conversation] : []; }),
    unsettledDeliveryIds: (conversationIds) => conversationIds.size
      ? unsettled.filter((delivery) => conversationIds.has(delivery.conversationId)).map((delivery) => delivery.id) : [],
  };
}

/**
 * The hygiene the inventory sidecar runs over accepted sends. Every write
 * waits for the registry lock off the loop (docs/design/
 * delivery-progress-and-drain.md, C4): the sidecar drains held sends too, so
 * a wait here would hold its own lanes. A write the lock refused leaves its
 * row for the next cycle; a refused ending skips its conversation's rollback,
 * so the pair stays together.
 */
export async function terminalizeStaleUndeliverableHeldDeliveries(
  registry: AgentRegistry,
  now: number = Date.now(),
  liveness: AccountLivenessOptions = {},
): Promise<string[]> {
  const snapshot = registry.readOnlySnapshot();
  const offLoop = async <T>(label: string, id: string | null, write: () => T): Promise<{ value: T } | null> => {
    const operationId = id ? snapshot.heldDeliveries[id]?.command.operationId ?? null : null;
    const written = await registry.deliveryWrite({ label, operationId }, write);
    return written.acquired ? { value: written.value } : null;
  };
  const probe = livenessProbe({ ...liveness, now: () => now });
  const terminalized = new Set<string>();
  for (const id of staleUndeliverableHeldDeliveryIds(snapshot, { ...liveness, now: () => now })) {
    const expected = snapshot.heldDeliveries[id]!;
    const settled = await offLoop("delivery.hygiene", id, () => registry.terminalizeStaleUndeliverableHeldDelivery(
      expected, { ...liveness, now: () => now },
    ));
    if (settled?.value?.state === "failed") terminalized.add(id);
  }
  const index = migrationHygieneIndex(snapshot);
  for (const intent of Object.values(snapshot.migrationIntents)) {
    const owned = index.ownedBy(intent.id);
    if (intent.state === "draining" && (intent.origin === "auto" || owned.some(owner => owner.migration?.creditGuard))) {
      await registry.stopMigrationIntent(intent.id, { expectedRevision: intent.revision,
        reason: "Automatic switching has retired. Select an account explicitly to continue." });
      continue;
    }
    const ids = index.unsettledDeliveryIds(new Set(owned.map((conversation) => conversation.id)));
    /* A rolled-back migration owns only deliveries whose latest admission was
       inside its drain window (#972). A resend can reuse an older reservation,
       so `createdAt` alone does not prove ownership. */
    const rolledBackConversationIds = new Set<RegistryConversation["id"]>();
    for (const conversation of owned) {
      if (conversation.migration?.phase !== "rolled-back") continue;
      rolledBackConversationIds.add(conversation.id);
    }
    let activeIds: string[] = [];
    for (const id of ids) {
      const delivery = snapshot.heldDeliveries[id];
      if (!delivery || !rolledBackConversationIds.has(delivery.conversationId)) {
        activeIds.push(id);
        continue;
      }
      const settled = await offLoop("delivery.hygiene", id, () => registry.terminalizeRolledBackMigrationDelivery(
        id,
        intent.id,
        ROLLED_BACK_MIGRATION_DELIVERY_REASON,
      ));
      if (!settled?.value) {
        activeIds.push(id);
        continue;
      }
      terminalized.add(id);
    }
    /* Once its intent is settled and its owned deliveries are terminal, the
       rolled-back block is spent residue: clearing it here disarms every later
       hygiene pass that would otherwise keep matching this conversation. A
       still-draining intent keeps the block so the drain's own bookkeeping
       (progress accounting, per-conversation opt-out) stays intact; the
       atomic ownership fence above already protects new messages meanwhile. */
    if (intent.state !== "draining") {
      /* A stop whose sweep was interrupted, by a refused write or by the
         process ending, left its marker on the intent: carry on from there. */
      if (intent.state === "stopped" && intent.stopSweep) await registry.continueMigrationStop(intent.id);
      for (const conversationId of rolledBackConversationIds) {
        await offLoop("migration.rollback", null, () => registry.clearRolledBackConversationMigration(conversationId, intent.id));
      }
      continue;
    }
    const deliveryConversationIds = new Set(activeIds.map((id) =>
      snapshot.heldDeliveries[id]?.conversationId).filter((id): id is RegistryConversation["id"] => Boolean(id)));
    const noProgress = migrationIntentIsStale(snapshot, intent, now);
    if (!noProgress) {
      for (const conversation of owned) {
        if (conversation.migration?.phase !== "requested"
          || !deliveryConversationIds.has(conversation.id)
          || migrationSourceHasLiveOwner(snapshot, conversation, probe)) continue;
        const reason = `delivery cancelled because source conversation ${conversation.id} has no live owner; send again to authorize a fresh delivery`;
        let refused = false;
        for (const id of activeIds) {
          if (snapshot.heldDeliveries[id]?.conversationId !== conversation.id) continue;
          const settled = await offLoop("delivery.hygiene", id, () => registry.terminalizeHeldDelivery(id, reason));
          if (!settled) { refused = true; continue; }
          if (settled.value.state === "failed") terminalized.add(id);
        }
        if (refused) continue;
        const revision = conversation.migration.revision;
        await offLoop("migration.rollback", null, () => registry.rollbackConversationMigration(conversation.id, revision));
        activeIds = activeIds.filter((id) => snapshot.heldDeliveries[id]?.conversationId !== conversation.id);
      }
    }
    if (!noProgress) continue;
    if (owned.some(conversation => migrationSourceIsWorking(snapshot, conversation, probe))) continue;
    const observations = new Map(owned.map(conversation => [conversation.id, migrationSourceObservation(snapshot, conversation)]));
    let nativeWork = false;
    for (const conversation of owned) {
      if (await migrationSourceHasNativeWork(snapshot, conversation, now)) { nativeWork = true; break; }
    }
    if (nativeWork) continue;
    const reason =
      `delivery cancelled because its owning account migration made no progress for ${MIGRATION_INTENT_PROGRESS_TIMEOUT_MS}ms; send again to authorize a fresh delivery`;
    /* The stop takes the write lock for the intent's own conversations and
       gives it up between the slices of its engine-wide opt-out. */
    if (!(await registry.stopMigrationIntent(intent.id, { expectedRevision: intent.revision, reason,
      canStop: current => !owned.some(conversation => {
        const latest = current.conversations[conversation.id];
        return latest?.migration?.intentId === intent.id
          && (migrationSourceIsWorking(current, latest, probe)
            || migrationSourceObservation(current, latest) !== observations.get(conversation.id));
      }),
    })).acquired) continue;
    const settledSnapshot = registry.readOnlySnapshot();
    for (const id of activeIds) {
      if (settledSnapshot.heldDeliveries[id]?.state === "failed") terminalized.add(id);
    }
  }
  return [...terminalized];
}

async function reconcilePagedDeliveryHygiene(registry: AgentRegistry, now: number): Promise<void> {
  const liveness = { now: () => now };
  const probe = livenessProbe(liveness);
  for (const id of registry.reaperKeys("uncertain")) {
    const delivery = registry.reaperDelivery(id);
    if (!delivery || !uncertainDeliveryPastGrace(delivery, probe)) continue;
    const written = await registry.deliveryWrite({ label: "delivery.hygiene", operationId: delivery.command.operationId }, () =>
      registry.terminalizeStaleUndeliverableHeldDelivery(delivery, liveness));
    if (!written.acquired) return;
    await yieldToRuntime();
  }
  for (const id of registry.reaperKeys("intents")) {
    const intent = registry.reaperIntent(id);
    if (!intent) continue;
    if (intent.state === "stopped" && intent.stopSweep) await registry.reaperContinueMigrationStop(id);
    let retired = intent.origin === "auto";
    let progress = migrationIntentLastProgressAt({ conversations: {} }, intent);
    for (const conversation of registry.reaperMigrationConversations(id)) {
      retired ||= conversation.migration?.creditGuard === true;
      progress = Math.max(progress, migrationIntentLastProgressAt({ conversations: { [conversation.id]: conversation } }, intent));
    }
    if (intent.state === "draining" && retired) {
      await registry.reaperStopMigrationIntent(id, intent.revision,
        "Automatic switching has retired. Select an account explicitly to continue.", () => true);
      continue;
    }
    const stale = progress > now || now - progress >= MIGRATION_INTENT_PROGRESS_TIMEOUT_MS;
    if (intent.state === "draining" && stale) {
      const stamp = createHash("sha256");
      let working = false;
      let verifiedProgress = migrationIntentLastProgressAt({ conversations: {} }, intent);
      for (const conversation of registry.reaperMigrationConversations(id)) {
        const view = registry.reaperMigrationView(conversation);
        const observation = migrationSourceObservation(view, conversation);
        verifiedProgress = Math.max(verifiedProgress,
          migrationIntentLastProgressAt({ conversations: { [conversation.id]: conversation } }, intent));
        if (migrationSourceIsWorking(view, conversation, probe, registry)
          || await migrationSourceHasNativeWork(view, conversation, now)) {
          working = true;
          break;
        }
        stamp.update(JSON.stringify([conversation.id, observation]));
        await yieldToRuntime();
      }
      if (!working && (verifiedProgress > now || now - verifiedProgress >= MIGRATION_INTENT_PROGRESS_TIMEOUT_MS)) {
        const observed = stamp.digest("hex");
        const reason = `delivery cancelled because its owning account migration made no progress for ${MIGRATION_INTENT_PROGRESS_TIMEOUT_MS}ms; send again to authorize a fresh delivery`;
        await registry.reaperStopMigrationIntent(id, intent.revision, reason, () => {
          const current = registry.reaperIntent(id);
          if (current?.updatedAt !== intent.updatedAt) return false;
          const fresh = createHash("sha256");
          for (const conversation of registry.reaperMigrationConversations(id)) {
            const view = registry.reaperMigrationView(conversation);
            if (migrationSourceIsWorking(view, conversation, probe, registry)) return false;
            fresh.update(JSON.stringify([conversation.id, migrationSourceObservation(view, conversation)]));
          }
          return fresh.digest("hex") === observed;
        });
      }
    }
    for (const conversation of registry.reaperMigrationConversations(id)) {
      const migration = conversation.migration!;
      if (migration.phase === "rolled-back") {
        for (const delivery of registry.reaperMigrationDeliveries(conversation.id)) {
          const written = await registry.deliveryWrite({ label: "delivery.hygiene", operationId: delivery.command.operationId }, () =>
            registry.terminalizeRolledBackMigrationDelivery(delivery.id, id, ROLLED_BACK_MIGRATION_DELIVERY_REASON));
          if (!written.acquired) return;
        }
        if (registry.reaperIntent(id)?.state !== "draining") {
          await registry.deliveryWrite({ label: "migration.rollback" }, () => registry.clearRolledBackConversationMigration(conversation.id, id));
        }
      } else if (intent.state === "draining" && !stale && migration.phase === "requested") {
        const sourceGone = () => {
          const current = registry.reaperConversation(conversation.id);
          return current?.migration?.intentId === id && current.migration.phase === "requested"
            && current.migration.revision === migration.revision && registry.reaperIntent(id)?.state === "draining"
            && !migrationSourceHasLiveOwner(registry.reaperMigrationView(current), current, probe, registry);
        };
        if (!sourceGone()) continue;
        const reason = `delivery cancelled because source conversation ${conversation.id} has no live owner; send again to authorize a fresh delivery`;
        for (const delivery of registry.reaperMigrationDeliveries(conversation.id)) {
          const written = await registry.deliveryWrite({ label: "delivery.hygiene", operationId: delivery.command.operationId }, () =>
            registry.reaperCancelLostSourceDelivery(delivery, reason, sourceGone));
          if (!written.acquired) break;
        }
      }
      await yieldToRuntime();
    }
  }
}

type ReaperCycleOptions = {
  registry?: AgentRegistry;
  files: FileEntry[];
  now?: number;
  actuation?: ReaperActuationOverrides;
};

/** Recovered pending work comes from durable launch/delivery rows every pass. */
export async function reconcileReaperRegistry(registry: AgentRegistry, now: number, actuation?: ReaperActuationOverrides): Promise<void> {
  try {
    if (registry.usesPagedInventory()) {
      await registry.reconcilePendingSupersedence();
    }
  } catch (error) {
    console.error("[reaper] pending supersedence reconciliation failed", error);
  }
  /* Stale undeliverable held-delivery convergence (#652): a delivery-uncertain
     attempt whose owning migration has settled and whose conversation has no
     live host/receipt can never resolve, yet it keeps counting as an owed turn
     and blocks account removal forever. The reaper cycle terminalizes exactly
     what `conversationIsLive` has already stopped counting as live, so the
     registry stops carrying it as owed. Registry hygiene, never a process kill,
     so it runs regardless of `LLV_REAPER_ENABLED`; failure never blocks the
     reaper. */
  try {
    if (registry.usesPagedInventory()) await reconcilePagedDeliveryHygiene(registry, now);
    else await terminalizeStaleUndeliverableHeldDeliveries(registry, now, {});
  } catch (error) {
    console.error("[reaper] stale undeliverable held-delivery convergence failed", error);
  }
  /* Durable launch/delivery convergence (#653/#922): reconcile either ordering
     of a terminal launch and its never-attempted initial delivery, including
     historical migration cancellations and promote-race assignments. Ambiguous
     attempted deliveries remain untouched. Pure registry mutation, independent
     of the runtime client, byte-stable when there is nothing to do. */
  try {
    /* Off the loop; refused, the next cycle converges it (C4). */
    if (registry.usesPagedInventory()) {
      for (const key of registry.reaperKeys("initial")) {
        const written = await registry.deliveryWrite({ label: "delivery.hygiene" }, () => registry.reaperFailedSpawnDelivery(key));
        if (!written.acquired) break;
        await yieldToRuntime();
      }
    } else if (registry.failedSpawnDeliveryCandidates()) {
      await registry.deliveryWrite({ label: "delivery.hygiene" }, () => registry.terminalizeFailedSpawnDeliveriesNow());
    }
  } catch (error) {
    console.error("[reaper] failed-spawn held-delivery convergence failed", error);
  }
  /* Completed structured conversations can retain a live Viewer writer claim
     after their recorded engine child exits without cleanup. Revalidate only
     those recorded PIDs and available start identities, then clear dead rows
     without signalling any process so ordinary recovery can claim them again. */
  try {
    await reconcileDeadStructuredRegistryHostsOffLoop(registry);
  } catch (error) {
    console.error("[reaper] dead structured-host ownership convergence failed", error);
  }
  /* Stale launch convergence (#334/#926): the reaper cycle is the while-running
     seam that turns dead-evidence pending receipts terminal and actuates due
     queued pins. Structured receipts wait for their required client. The pass
     is bounded and idempotent; its failure never blocks the reaper. */
  try {
    const inventorySidecar = process.env.LLV_ACCOUNT_CONTROLLER_INVENTORY_WORKER === "1";
    const pageRegistry = registry.usesPagedInventory();
    const hasSpawnWork = !inventorySidecar || (pageRegistry
      ? !registry.reaperKeys("open").next().done || !registry.reaperKeys("starting").next().done
      : registry.openSpawnReceipts().length > 0
        || registryLivenessRows(registry.readOnlySnapshot()).entries.some(entry => entry.status === "starting"));
    if (hasSpawnWork) {
      const runtimeClientForSpawns = (actuation?.runtimeClient ?? runtimeHostClient)();
      await (actuation?.terminalizeStaleSpawns ?? terminalizeStaleStructuredSpawns)(registry, runtimeClientForSpawns, {
        repairFailures: !inventorySidecar,
        pageRegistry,
        now: () => now,
      });
    }
  } catch (error) {
    console.error("[reaper] stale structured spawn convergence failed", error);
  }
  try {
    await registry.deliveryWrite({ label: "registry.archive" }, () => registry.archiveInactiveRows(undefined, true));
  } catch (error) {
    console.error("[reaper] registry archive convergence failed",error);
  }
  const prior = retirementSampleSequence();
  try {
    await registry.retireSupersededArchive();
  } catch (error) {
    console.error("[reaper] registry archive retirement failed",error);
  } finally {
    if (retirementSampleSequence() !== prior) console.info("registry.retire",JSON.stringify(retirementDiagnostics(prior)));
  }
}

/** Authorship evidence, the actuation journal and the last report are durable. */
export async function publishReaperReport(options: ReaperCycleOptions): Promise<ReaperReport> {
  const registry = options.registry ?? agentRegistry();
  const now = options.now ?? Date.now();
  const cycle: CycleEvidence = { authored: new Set(), scanned: new Map() };
  const report = evaluateReaper(await makeInput(registry, options.files, cycle, now, options.actuation));
  const completed = await runEvaluatedReaper(report, {
    actuate: (agent) => actuateCandidate(registry, options.files, cycle, agent, options.actuation),
    journal: appendJournal,
  });
  writeJsonDurably(REPORT_FILE(), completed);
  return completed;
}

/** The report evaluates process ownership separately from the durable
    authorship proof budget. Keep the report fresh even with no catalog yet. */
export async function publishPagedReaperReport(registry: AgentRegistry, now = Date.now(), actuation?: ReaperActuationOverrides): Promise<ReaperReport> {
  const cycle: CycleEvidence = { authored: new Set(), scanned: new Map() };
  const completed = await publishReaperReport({ registry, files: [], now, actuation });
  const budget = { remaining: AUTHORSHIP_CYCLE_BUDGET_BYTES };
  const flows = (actuation?.loadFlows ?? loadFlows)();
  for await (const { rows } of inventoryCatalogPages()) {
    if (budget.remaining <= 0) break;
    await refreshAuthorship(registry, flows, rows.map(row => row.file), cycle, budget);
    cycle.authored.clear();
    cycle.scanned.clear();
    await yieldToRuntime();
  }
  return completed;
}

export async function runReaperCycle(options: ReaperCycleOptions): Promise<ReaperReport> {
  const registry = options.registry ?? agentRegistry();
  const now = options.now ?? Date.now();
  await reconcileReaperRegistry(registry, now, options.actuation);
  return publishReaperReport({ ...options, registry, now });
}

export function readReaperReport(): ReaperReport | null {
  const parsed = readJsonCache(REPORT_FILE()) as ReaperReport | undefined;
  return parsed && typeof parsed === "object" && Array.isArray(parsed.agents) ? parsed : null;
}
