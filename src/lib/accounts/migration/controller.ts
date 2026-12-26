import { withoutUnsupportedApiCredentials } from "@/lib/environmentIsolation";
import { accountsCollectionRevision } from "@/lib/accounts/accountsStore";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { activeClaudeAccountId, setActiveClaudeAccount } from "@/lib/accounts/claude";
import { activeCodexAccountId, codexAccountsMutationLocked, listCodexAccounts, setActiveCodexAccount, setCodexAccountLoginPane } from "@/lib/accounts/codex";
import { managedCodexRuntime } from "@/lib/accounts/codexRuntime";
import { withAccountMutationLockAsync } from "@/lib/accounts/accountMutation";
import { reapCodexAppServersOnExit } from "@/lib/accounts/codexAppServer";
import { agentRegistry, RegistryWriterBusyError, type AgentRegistry } from "@/lib/agent/registry";
import { sessionKeyFromTranscript } from "@/lib/agent/sessionKey";
import { yieldToRuntime } from "@/lib/cooperative";
import { createHash } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { loadFlows } from "@/lib/flows/store";
import { reconcileHandoffConversationOwnershipCooperatively } from "@/lib/handoffLineage";
import { listFilesWithProjectCatalog, reconcileFileControllers } from "@/lib/scanner";
import { persistedFileScanSnapshot } from "@/lib/scanner/scanCache";
import { INVENTORY_PAGE_SIZE, inventoryCatalogPages } from "@/lib/scanner/inventoryCatalog";
import { coordinatedControllerScan } from "@/lib/scanner/scanCoordinator";
import { pidAlive, readPpid } from "@/lib/scanner/process";
import { publishPagedReaperReport, reconcileReaperRegistry, runReaperCycle } from "@/lib/reaperRuntime";
import { runHeadlessProcessReaper } from "@/lib/headlessProcessReaper";
import type { BoardTask } from "@/lib/tasks/types";
import { pathForPanePid, reconcileTasks } from "@/lib/tasks/reconcile";
import { loadTasksForList, mutateTasks } from "@/lib/tasks/store";
import { waitForStateLock } from "@/lib/state/lockWait";
import { spawnViewerResidentWorker } from "@/lib/viewerWorkerLifecycle";
import { backgroundCommand, endedByKernel, lowerSpawnedPriority, MAINTENANCE_SCOPE_ALLOWANCE_BYTES } from "@/lib/maintenance/backgroundPriority";
import { MIGRATION_RSS_CAP_BYTES } from "@/lib/maintenance/limits";
import { recordPass, type PassOutcome } from "@/lib/maintenance/passLedger";
import { processTreeUsage, watchProcessMemory } from "@/lib/maintenance/processUsage";
import { trackBackgroundWorker } from "@/lib/maintenance/workers";

import { reconcileInventoryCatalogRepairs, reconcileMigrationInventory,
  reconcileMigrations, reconcilePagedMigrationInventory, type HeldDeliveryPort } from "./coordinator";
import { createMigrationDeliveryPort } from "./deliveryPort";
export { createMigrationDeliveryPort } from "./deliveryPort";
import { ACCOUNT_MIGRATION_PASS_INTERVAL_MS, HELD_DRAIN_PASS_BUDGET_MS, registerAccountMigrationTick } from "./controllerSignal";
import type { SuccessorProviderPort } from "./contracts";
import { RegisteredSuccessorProvider } from "./provider";
import { providerThrottleAdmission } from "@/lib/limitsThrottle";
import { QUOTA_RETRY_MS } from "./quotaPolicy";
import { QuotaController } from "./quotaController";
import { safeProviderDiagnostic } from "./safeHistoryCopy";
import { requestStructuredDeliveryQueue } from "@/lib/runtime/structuredDeliverySignal";
import { structuredStartupStatus } from "@/lib/runtime/startupStatus";
import { withoutOperationLease } from "@/lib/operationLease";
import { statePath } from "@/lib/configDir";

const INITIAL_INVENTORY_DELAY_MS = 1_000;
const INVENTORY_WORKER_RESTART_MS = 1_000;
const QUOTA_TICK_DEADLINE_MS = 20_000;
const QUOTA_ENGINES = ["claude", "codex", "copilot", "antigravity"] as const;

export type QuotaAttemptResult = { at: string; outcome: "done" | "deferred" | "failed" | "time-cap"; durationMs: number; reason?: string };
type QuotaAttemptLedger = Partial<Record<typeof QUOTA_ENGINES[number], QuotaAttemptResult[]>>;
const QUOTA_ATTEMPT_HISTORY_LIMIT = 32;

/** Keep a bounded outcome history per engine so stalls and deferrals remain
 * visible across polls without growing the state file indefinitely. */
export function recordQuotaAttempt(engine: typeof QUOTA_ENGINES[number], result: QuotaAttemptResult): void {
  const file = statePath("maintenance", "account-quota.json");
  let ledger: QuotaAttemptLedger = {};
  try { ledger = JSON.parse(fs.readFileSync(file, "utf8")) as QuotaAttemptLedger; } catch { /* first record */ }
  const history = Array.isArray(ledger[engine]) ? ledger[engine]! : [];
  ledger[engine] = [...history, result].slice(-QUOTA_ATTEMPT_HISTORY_LIMIT);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(ledger), { mode: 0o600 });
    fs.renameSync(temporary, file);
  } catch (error) {
    console.error("[account migration controller] quota attempt record not written", error instanceof Error ? error.message : String(error));
  }
}

const deliveryPort = createMigrationDeliveryPort();

type QuotaPort = {
  tick(engine: "claude" | "codex" | "copilot" | "antigravity", remainingMs?: () => number, options?: { periodic: boolean }): Promise<void | "done" | "deferred">;
  unsettledForMs?(): number;
};
type QuotaOutcome = PromiseSettledResult<void | "done" | "deferred">;
interface QuotaTickOwner {
  outcomes: (QuotaOutcome | null)[];
  settled: boolean;
  listeners: Set<() => void>;
}
const quotaHost = process as typeof process & {
  __llvMigrationQuotaEngineOwners?: WeakMap<AgentRegistry, WeakMap<QuotaPort, Map<typeof QUOTA_ENGINES[number], Promise<QuotaOutcome>>>>;
};
const quotaOwners = quotaHost.__llvMigrationQuotaEngineOwners ??= new WeakMap();

/** Per-engine probe ownership survives a cycle deadline. A later cycle can
 * keep healthy engines moving while it reuses the timed-out engine's owner. */
function ownedQuotaTick(registry: AgentRegistry, quota: QuotaPort, deadlineMs = QUOTA_TICK_DEADLINE_MS, periodic = false, claudeOnly = false): QuotaTickOwner {
  let owners = quotaOwners.get(registry);
  if (!owners) quotaOwners.set(registry, owners = new WeakMap());
  let active = owners.get(quota);
  if (!active) owners.set(quota, active = new Map());
  const owner: QuotaTickOwner = { outcomes: [null, null, null, null], settled: false, listeners: new Set() };
  void withoutOperationLease(() => Promise.all(
    QUOTA_ENGINES.map(async (engine, index) => {
      if (claudeOnly && engine !== "claude") return;
      const alreadyRunning = active!.get(engine);
      // A regular tick just before the deadline may still be reading a peer.
      // Recheck the due accounts as soon as its engine slot is released.
      if (claudeOnly && alreadyRunning) await alreadyRunning;
      if (active!.has(engine)) {
        owner.outcomes[index] = { status: "fulfilled", value: undefined };
        return;
      }
      const started = Date.now();
      const deadline = performance.now() + deadlineMs;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const work = Promise.resolve().then(() => withViewerOperation("controller.account-quota", () => quota.tick(engine, () => deadline - performance.now(), { periodic })))
        .then((value): QuotaOutcome => ({ status: "fulfilled", value }), (error): QuotaOutcome => {
          console.error("[account migration controller] quota tick failed", { engine, error: safeProviderDiagnostic(error) });
          return { status: "rejected", reason: error };
        }).finally(() => { active!.delete(engine); });
      active!.set(engine, work);
      const timed = new Promise<"time-cap">(resolve => {
        timer = setTimeout(() => resolve("time-cap"), deadlineMs);
        timer.unref?.();
      });
      const winner = await Promise.race([work, timed]);
      if (winner === "time-cap") {
          recordQuotaAttempt(engine, { at: new Date().toISOString(), outcome: "time-cap", durationMs: Date.now() - started, reason: "quota-tick-deadline" });
          owner.outcomes[index] = { status: "fulfilled", value: undefined };
      } else {
        clearTimeout(timer);
        if (winner.status === "fulfilled") {
          const outcome = winner.value === "deferred" ? "deferred" : "done";
          recordQuotaAttempt(engine, { at: new Date().toISOString(), outcome, durationMs: Date.now() - started });
        } else {
          recordQuotaAttempt(engine, { at: new Date().toISOString(), outcome: "failed", durationMs: Date.now() - started,
            reason: "quota-tick-failed" });
        }
        owner.outcomes[index] = winner;
      }
      if (timer) clearTimeout(timer);
    }),
  )).then(() => {
    owner.settled = true;
    for (const notify of owner.listeners) notify();
    owner.listeners.clear();
  });
  return owner;
}

export async function reconcileAccountMigrationCycle(
  registry: AgentRegistry,
  quota: QuotaPort | null,
  provider: SuccessorProviderPort = new RegisteredSuccessorProvider(),
  delivery: HeldDeliveryPort = deliveryPort,
  passBudgetMs = HELD_DRAIN_PASS_BUDGET_MS,
  quotaDeadlineMs = QUOTA_TICK_DEADLINE_MS,
): Promise<void> {
  const startedAt = performance.now();
  const remaining = () => Math.max(0, passBudgetMs - (performance.now() - startedAt));
  if (!remaining()) return;
  try {
    // Reservation writes and startup already compact their own evidence.
    // An idle controller must not open a whole-registry mutation for hygiene.
    const quotaOwner = quota && ownedQuotaTick(registry, quota, quotaDeadlineMs);
    let quotaDone!: () => void;
    const quotaAcknowledgement = new Promise<void>(resolve => {
      quotaDone = resolve;
      if (!quotaOwner || quotaOwner.settled) resolve();
      else quotaOwner.listeners.add(resolve);
    });
    let acknowledged = false;
    let migrationOutcomes: QuotaOutcome[] = [];
    const migration = Promise.allSettled([
      reconcileMigrations(provider, delivery, registry, { passBudgetMs: remaining() }),
    ]).then(outcomes => {
      migrationOutcomes = outcomes;
      if (acknowledged) for (const outcome of outcomes) if (outcome.status === "rejected") {
        console.error("[account migration controller] late reconciliation failed", safeProviderDiagnostic(outcome.reason));
      }
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([Promise.all([quotaAcknowledgement, migration]), new Promise<void>(resolve => {
        timer = setTimeout(resolve, remaining());
      })]);
    } finally {
      acknowledged = true;
      quotaOwner?.listeners.delete(quotaDone);
      if (timer) clearTimeout(timer);
    }
    const failures = [...(quotaOwner?.outcomes ?? []), ...migrationOutcomes]
      .filter((outcome): outcome is PromiseRejectedResult => outcome?.status === "rejected");
    // Delivery owns its wake and deadline. A migration pass cannot join the
    // lifetime of the general queue while more admissions keep it busy.
    await withoutOperationLease(() => requestStructuredDeliveryQueue(remaining()));
    // A busy peer must not hide another peer's failure.
    const failure = failures.find(outcome => !reconciliationWriterBusy(outcome.reason)) ?? failures[0];
    if (failure) throw failure.reason;
  } catch (error) {
    if (!reconciliationWriterBusy(error)) throw error;
    // Failed transactions leave durable work for the next scheduled/requested pass.
    console.warn("[account migration controller] reconciliation deferred: SQLite writer busy; retrying next pass");
  }
}

function reconciliationWriterBusy(error: unknown): boolean {
  return error instanceof RegistryWriterBusyError
    || (error instanceof Error && (error as { code?: string }).code === "SQLITE_BUSY");
}

// Compatibility routing reads persisted membership only. Neither getter nor
// setter may resolve a provider catalog or credentials inside this lease.
export async function syncCompatibilityRouting(registry: AgentRegistry): Promise<void> {
  const current = registry.engineRoutingSnapshot();
  const claudeNeedsSync = (() => {
    try { return Boolean(current.claude.activeAccountId && current.claude.activeAccountId !== activeClaudeAccountId()); }
    catch { return true; }
  })();
  const codexNeedsSync = (() => {
    try { return Boolean(current.codex.activeAccountId && current.codex.activeAccountId !== activeCodexAccountId()); }
    catch { return true; }
  })();
  if (!claudeNeedsSync && !codexNeedsSync) return;
  await withAccountMutationLockAsync(() => {
    const snapshot = registry.engineRoutingSnapshot();
    const claude = snapshot.claude.activeAccountId;
    const codex = snapshot.codex.activeAccountId;
    try { if (claude && claude !== activeClaudeAccountId()) setActiveClaudeAccount(claude); } catch { /* registry routing stays authoritative */ }
    try { if (codex && codex !== activeCodexAccountId()) setActiveCodexAccount(codex); } catch { /* registry routing stays authoritative */ }
  }, { caller: "compatibility routing" });
}

/** Settles the device logins that still have a transition ahead of them. A
    completed one is left alone: observing it started an app-server child and
    took the account lock every minute for nothing. */
export async function reconcileAccountLogins(): Promise<void> {
  const mutationLocked = codexAccountsMutationLocked();
  const runtime = managedCodexRuntime();
  await Promise.all(listCodexAccounts().map(async (account) => {
    /* A login pane recorded by an older release names a terminal window that
       no release opens any more; the record is dropped. Main's own device
       login (#2166) settles the way a managed one does. */
    if (account.loginPane && !mutationLocked) setCodexAccountLoginPane(account.id, null);
    if (runtime.loginUnsettled(account)) await runtime.loginSnapshot(account);
  }));
}

type InventorySnapshot = Awaited<ReturnType<typeof reconcileMigrationInventory>>;
type ConversationLookup = Pick<AgentRegistry, "conversationForPath" | "canonicalConversationId" | "conversation">;
type ControllerScan = Awaited<ReturnType<typeof listFilesWithProjectCatalog>>;

const INCOMPLETE_CONTROLLER_SCAN: ControllerScan = {
  files: [],
  projectCatalog: [],
  complete: false,
};

export function accountControllerScan(
  env: Readonly<Record<string, string | undefined>> = process.env,
  persisted: () => ControllerScan | undefined = persistedFileScanSnapshot,
  live: () => Promise<ControllerScan> = coordinatedControllerScan,
): Promise<ControllerScan> {
  if (env.LLV_ACCOUNT_CONTROLLER_INVENTORY_WORKER !== "1") return live();
  return Promise.resolve(persisted() ?? INCOMPLETE_CONTROLLER_SCAN);
}

export interface AccountMigrationControllerCyclePorts {
  scan: () => ReturnType<typeof listFilesWithProjectCatalog>;
  reconcileInventory: (registry: AgentRegistry, files: ControllerScan["files"], onTranscriptRead?: (pathname: string, complete: boolean) => void) => Promise<InventorySnapshot>;
  reconcileHandoffOwnership: (lookup: ConversationLookup) => Promise<void>;
  reconcileFiles: typeof reconcileFileControllers;
  reconcileRuntime: (registry: AgentRegistry, files: ControllerScan["files"]) => Promise<void>;
  reconcileTaskStore: (registry: AgentRegistry, files: ControllerScan["files"]) => void | Promise<void>;
  syncRouting: (registry: AgentRegistry) => void | Promise<void>;
  reconcileMigrationCycle: (registry: AgentRegistry, quota: QuotaPort | null) => Promise<void>;
}

async function reconcileControllerRuntime(registry: AgentRegistry, files: ControllerScan["files"]): Promise<void> {
  await reconcileAccountLogins();
  try {
    await runReaperCycle({ registry, files });
  } catch (error) {
    console.error("[agent reaper] lifecycle reconciliation failed", error);
  }
  await reconcileHeadlessReviewers();
  /* Structured host retirement (#747) is NOT called from here. This
     reconciliation runs in the inventory sidecar, a separate OS process that
     never bound the structured delivery queue, so it can establish neither a
     host's ownership nor its live transports. The sweep runs with the release
     that owns traffic instead — see `startStructuredHostRetirement`. */
}

async function reconcileHeadlessReviewers(): Promise<void> {
  try {
    const report = await runHeadlessProcessReaper({ flows: loadFlows() });
    if (report.signaled > 0) console.warn(`[headless process reaper] terminated ${report.signaled} stale process group(s)`);
  } catch (error) {
    console.error("[headless process reaper] reconciliation failed", error);
  }
}

async function reaperMaintenancePoll(registry: AgentRegistry): Promise<void> {
  await reconcileHeadlessReviewers();
  try {
    await publishPagedReaperReport(registry);
  } catch (error) {
    console.error("[agent reaper] report failed", error);
  }
  try {
    await reconcileAccountLogins();
  } catch (error) {
    console.error("[account migration controller] login reconciliation failed", error);
  }
  await reconcileReaperRegistry(registry, Date.now());
}

async function reconcileControllerTasks(registry: AgentRegistry, files: ControllerScan["files"]): Promise<void> {
  const reconcile = <Tasks extends readonly BoardTask[]>(tasks: Tasks) => reconcileTasks(files, tasks, {
    pathForPanePid: (panePid, entries) => pathForPanePid(entries, panePid, readPpid),
    panePidAlive: pidAlive,
    conversationIdForPath: (pathname) => registry.conversationForPath(pathname)?.id ?? null,
    canonicalConversationId: (conversationId) => conversationId.startsWith("conversation_")
      ? registry.canonicalConversationId(conversationId as `conversation_${string}`) : null,
    pathForConversationId: (conversationId) => conversationId.startsWith("conversation_")
      ? registry.conversation(conversationId as `conversation_${string}`)?.generations.at(-1)?.path ?? null : null,
  });
  await waitForStateLock("controller.tasks", () => {
    if (!reconcile(loadTasksForList()).dirty) return;
    mutateTasks((current) => {
      // Recheck live registry and process evidence after writer admission.
      const reconciled = reconcile(current);
      return { tasks: reconciled.dirty ? reconciled.tasks : undefined, result: undefined };
    });
  }, { subject: "tasks" });
}

const DEFAULT_CONTROLLER_CYCLE_PORTS: AccountMigrationControllerCyclePorts = {
  // The inventory sidecar consumes the completed snapshot published by the
  // Viewer. Process-wide coordination cannot cover a separate OS process.
  scan: () => accountControllerScan(),
  reconcileInventory: (registry, files, onTranscriptRead) => reconcileMigrationInventory(registry, files, {
    readOnlySnapshot: true, incrementalInventory: true, onTranscriptRead,
  }),
  reconcileHandoffOwnership: reconcileHandoffConversationOwnershipCooperatively,
  reconcileFiles: reconcileFileControllers,
  reconcileRuntime: reconcileControllerRuntime,
  reconcileTaskStore: reconcileControllerTasks,
  syncRouting: syncCompatibilityRouting,
  reconcileMigrationCycle: reconcileAccountMigrationCycle,
};

/** Only fields consumed by inventory. Presentation/usage overlays may change
    on every scan without changing a conversation observation. */
function inventoryFileSignature(file: ControllerScan["files"][number]): string {
  return JSON.stringify([file.path, file.engine, file.parent, file.size, file.mtime,
    file.activity, file.activityReason, file.proc, file.pid, file.derivationComplete,
    Boolean(file.rateLimit), file.cwd, file.launchModel, file.model, file.effort,
    file.title, file.project, file.goal, file.plan, file.nativeForkSourceThreadId,
    file.sessionStartedAt]);
}

export class AccountMigrationController {
  // Membership bounds the cursor; removed files leave no retained signature.
  private inventoryInputs = new Map<string, string>();
  private inventoryRevision: string | null = null;
  private inventoryContexts = new Map<string, string>();
  private inventoryPending = new Set<string>();
  private inventoryCursor = 0;
  private running: Promise<void> | null = null;
  private trailingCycleRequested = false;
  private readonly ports: AccountMigrationControllerCyclePorts;

  constructor(
    private readonly registry: AgentRegistry = agentRegistry(),
    private readonly quota: QuotaPort | null = new QuotaController(registry),
    private readonly cycle: (() => Promise<void>) | null = null,
    ports: Partial<AccountMigrationControllerCyclePorts> = {},
  ) {
    this.ports = { ...DEFAULT_CONTROLLER_CYCLE_PORTS, ...ports };
  }

  tick(): Promise<void> {
    if (this.running) {
      this.trailingCycleRequested = true;
      return this.running;
    }
    this.running = this.runRequestedCycles().finally(() => { this.running = null; });
    return this.running;
  }

  poll(): Promise<void> {
    if (this.running) return this.running;
    return this.tick();
  }

  private async runRequestedCycles(): Promise<void> {
    let failure: unknown = null;
    do {
      this.trailingCycleRequested = false;
      try { await withViewerOperation("controller.account-migration", () => this.cycle?.() ?? this.run()); }
      catch (error) { failure ??= error; }
    } while (this.trailingCycleRequested);
    if (failure) throw failure;
  }

  private async run(): Promise<void> {
    const { files, complete } = await this.ports.scan();
    if (!complete) return;
    await yieldToRuntime();
    // Routing and account changes can reassign an otherwise unchanged transcript.
    // These are narrow metadata reads; quota writes do not invalidate inventory.
    const revision = JSON.stringify([accountsCollectionRevision(),
      this.registry.engineRouting("claude").activeAccountId, this.registry.engineRouting("codex").activeAccountId]);
    const nextInputs = new Map(files.map(file => [file.path, inventoryFileSignature(file)]));
    const filesByPath = new Map(files.map(file => [file.path, file]));
    const pathByThreadId = new Map<string, string>();
    for (const file of files) {
      const threadId = file.engine === "codex" ? sessionKeyFromTranscript("codex", file.path)?.sessionId : null;
      if (threadId && !pathByThreadId.has(threadId)) pathByThreadId.set(threadId, file.path);
    }
    for (const pathname of this.inventoryPending) if (!nextInputs.has(pathname)) this.inventoryPending.delete(pathname);
    const contextFor = (pathname: string): string => {
      const scoped = this.registry.activityConversationSnapshot(pathname);
      const parentPath = filesByPath.get(pathname)?.parent ?? null;
      const parent = parentPath ? this.registry.conversationForPath(parentPath) : null;
      const sourceThreadId = filesByPath.get(pathname)?.nativeForkSourceThreadId ?? null;
      const sourcePath = sourceThreadId ? pathByThreadId.get(sourceThreadId) ?? null : null;
      const source = sourcePath ? this.registry.conversationForPath(sourcePath) : null;
      return JSON.stringify([
        Object.values(scoped.conversations).map(row => [row.id, row.generations.at(-1)?.id,
          row.generations.find(generation => generation.path === pathname)?.launchProfile, row.turn, row.continuityPaths, row.projectOwnership]),
        Object.values(scoped.entries).map(row => [row.status, row.host, Boolean(row.structuredHost), row.structuredHost?.process, row.claimOwner, row.pendingAction]),
        scoped.conversationAliases, scoped.lineageEdges, scoped.memberships,
        Object.values(scoped.receipts).map(row => [row.launchId, row.state, row.parentConversationId, row.launcher?.conversationId]),
        Object.values(scoped.heldDeliveries).filter(item => item.state === "delivered").map(item => item.deliveredAt),
        parentPath, parent && [parent.id, parent.turn, parent.generations.at(-1)?.id, parent.continuityPaths],
        sourceThreadId, sourcePath, source && [source.id, source.turn, source.generations.at(-1)?.id, source.continuityPaths],
      ]);
    };
    // A host, alias or delivery may change without a transcript write. Revisit
    // at most 32 paths per poll, rotating across the current catalog.
    const cursorPaths = [...nextInputs.keys()].sort();
    const checkedPaths = new Set<string>();
    for (let visited = 0; visited < Math.min(32, cursorPaths.length); visited++) {
      checkedPaths.add(cursorPaths[(this.inventoryCursor + visited) % cursorPaths.length]!);
    }
    const checkedContexts = new Map([...checkedPaths].map(pathname => [pathname, contextFor(pathname)]));
    const contextChanged = new Set([...checkedPaths].filter(pathname => checkedContexts.get(pathname) !== this.inventoryContexts.get(pathname)));
    const nextCursor = cursorPaths.length ? (this.inventoryCursor + checkedPaths.size) % cursorPaths.length : 0;
    const changed = revision !== this.inventoryRevision ? files
      : files.filter(file => nextInputs.get(file.path) !== this.inventoryInputs.get(file.path)
        || contextChanged.has(file.path) || (checkedPaths.has(file.path) && this.inventoryPending.has(file.path)));
    const observedBefore = new Map(changed.map(file => [file.path, checkedContexts.get(file.path) ?? contextFor(file.path)]));
    const transcriptReads = new Map<string, boolean>();
    const inventoryRan = this.inventoryRevision === null || changed.length > 0;
    if (inventoryRan) {
      await this.ports.reconcileInventory(this.registry, changed, (pathname, complete) => transcriptReads.set(pathname, complete));
    }
    // Acknowledge the pre-write context only when the corresponding transcript
    // read completed and no concurrent registry writer changed its dependency.
    const observedContexts = new Map<string, string>();
    // No await separates acknowledgement and pending detection. Share those
    // reads within this phase, then discard them before the next phase yields.
    const settledContexts = inventoryRan ? new Map<string, string>() : checkedContexts;
    const settledContext = (pathname: string) => {
      if (!settledContexts.has(pathname)) settledContexts.set(pathname, contextFor(pathname));
      return settledContexts.get(pathname)!;
    };
    for (const [pathname, context] of observedBefore) {
      if (transcriptReads.get(pathname) === false) this.inventoryPending.add(pathname);
      else if (settledContext(pathname) === context) {
        this.inventoryPending.delete(pathname);
        observedContexts.set(pathname, context);
      }
    }
    // Inventory can admit a provider source while this pass is awaiting its
    // write. Keep dependants pending so their carried observations are replayed
    // against the newly admitted owner on the next bounded cursor visit.
    for (const pathname of checkedPaths) {
      if (settledContext(pathname) !== checkedContexts.get(pathname)) this.inventoryPending.add(pathname);
    }
    await yieldToRuntime();
    // Ownership stores can change independently of the scanner. Their lookups
    // remain keyed and do not need an assembled registry snapshot.
    const inventoryLookup: ConversationLookup = this.registry;
    await this.ports.reconcileHandoffOwnership(inventoryLookup);
    await yieldToRuntime();
    // Flow/pipeline deadlines and question routing also advance with no file
    // changes, so their existing scheduled pass keeps the full live catalog.
    await this.ports.reconcileFiles(files, {
      inventoryChanged: this.inventoryRevision === null || changed.length > 0 || nextInputs.size !== this.inventoryInputs.size,
    });
    await yieldToRuntime();
    await this.ports.reconcileRuntime(this.registry, files);
    await yieldToRuntime();
    await this.ports.reconcileTaskStore(this.registry, files);
    await yieldToRuntime();
    await this.ports.syncRouting(this.registry);
    await this.ports.reconcileMigrationCycle(this.registry, this.quota);
    // A failed phase acknowledges nothing, including incomplete scans and
    // account/routing changes that arrived while a previous phase awaited.
    this.inventoryInputs = nextInputs;
    this.inventoryRevision = revision;
    this.inventoryCursor = nextCursor;
    for (const pathname of this.inventoryContexts.keys()) if (!nextInputs.has(pathname)) this.inventoryContexts.delete(pathname);
    for (const [pathname, context] of observedContexts) this.inventoryContexts.set(pathname, context);
  }
}

const globalController = globalThis as unknown as {
  __llvAccountMigrationController?: AccountMigrationController;
  __llvAccountMigrationFastController?: AccountMigrationController;
  __llvAccountMigrationStopPolling?: () => void;
  __llvAccountQuotaStopPolling?: () => void;
  __llvAccountMaintenanceWorkers?: Map<AccountWorkerRole, ChildProcess>;
  __llvAccountMaintenanceRestarts?: Map<AccountWorkerRole, ReturnType<typeof setTimeout>>;
  __llvAccountMaintenanceStopPolling?: () => void;
};

function schedulePoll(run: () => void, delayMs: number) {
  const timer = setTimeout(run, delayMs);
  timer.unref?.();
  return () => clearTimeout(timer);
}

/** Space inventory from completion so a slow pass always yields a full idle
    interval, even when it ran longer than the polling period (#1983). */
export function pollAccountMigrationInventory(
  controller: Pick<AccountMigrationController, "poll">,
  schedule: (run: () => void, delayMs: number) => () => void = schedulePoll,
  report: (outcome: "done" | "failed", durationMs: number) => void = () => {},
): () => void {
  let stopped = false;
  let cancel = () => {};
  const run = () => {
    const startedAt = Date.now();
    let outcome: "done" | "failed" = "done";
    void controller.poll().catch(error => {
      outcome = "failed";
      console.error("[account migration controller] durable reconciliation tick failed", error);
    }).finally(() => {
      report(outcome, Date.now() - startedAt);
      if (!stopped) cancel = schedule(run, ACCOUNT_MIGRATION_PASS_INTERVAL_MS);
    });
  };
  cancel = schedule(run, INITIAL_INVENTORY_DELAY_MS);
  return () => { stopped = true; cancel(); };
}

/** The Viewer keeps quota readings fresh even if the inventory sidecar is
 * restarting or waiting for the transcript catalog. Request-driven passes
 * coalesce with this poll on the same quota owner. */
export function pollAccountQuota(registry: AgentRegistry, quota: QuotaPort,
  schedule: Parameters<typeof pollAccountMigrationInventory>[1] = schedulePoll, deadlineMs = QUOTA_TICK_DEADLINE_MS,
  onStuck: (unsettledMs: number) => void = endStuckQuotaWorker): () => void {
  // Retry-After starts at response time. A minute tick can fall just before
  // its deadline, so wake Claude separately within the coming minute.
  const retries = new Set<() => void>();
  const stop = pollAccountMigrationInventory({ poll: async () => {
    const unsettled = quota.unsettledForMs?.() ?? 0;
    if (unsettled >= QUOTA_STUCK_MS) onStuck(unsettled);
    else {
      const now = Date.now();
      const deadlines = new Set<number>();
      for (const row of registry.quotaObservations("claude")) {
        const wait = providerThrottleAdmission(row.provenance, now);
        if (!wait) continue;
        const due = Math.max(Date.parse(wait.retryAt), (row.failedPollAt ?? 0) + QUOTA_RETRY_MS);
        if (due < now + ACCOUNT_MIGRATION_PASS_INTERVAL_MS) deadlines.add(due);
      }
      for (const due of deadlines) {
        const cancel = schedule(() => {
          retries.delete(cancel);
          ownedQuotaTick(registry, quota, deadlineMs, true, true);
        }, Math.max(0, due - Date.now()));
        retries.add(cancel);
      }
      ownedQuotaTick(registry, quota, deadlineMs, true);
    }
  } }, schedule);
  return () => { stop(); for (const cancel of retries) cancel(); retries.clear(); };
}

/** Every read ends within its 20-second engine deadline unless something under
 * it never answers. Such a read holds its engine or account for the life of
 * the process, so the second poll that still finds it ends the worker. */
export const QUOTA_STUCK_MS = 1.5 * ACCOUNT_MIGRATION_PASS_INTERVAL_MS;

/** The replacement quota worker resumes from the durable observation clocks. */
function endStuckQuotaWorker(unsettledMs: number): void {
  console.error("[account migration controller] quota read never settled; restarting the quota worker", { unsettledMs: Math.round(unsettledMs) });
  process.exit(75);
}

/** A poll still running after this long ends the sidecar. */
const INVENTORY_PASS_CAP_MS = 30 * 60_000;
/** A sidecar ended at its memory cap waits this long before a fresh one. */
const INVENTORY_MEMORY_RESTART_MS = 15 * 60_000;

function recordInventoryPass(outcome: PassOutcome, durationMs?: number): void {
  recordPass("account-migrations", { at: new Date().toISOString(), outcome, removed: 0, errors: outcome === "done" ? 0 : 1,
    ...(durationMs === undefined ? {} : { durationMs }) }, { backoff: false });
}

/** A stuck poll ends this sidecar. The Viewer starts a fresh one, and the
    durable reconciliation resumes from its stored position. */
function boundedPoll(controller: Pick<AccountMigrationController, "poll">, role: AccountWorkerRole = "inventory"): Pick<AccountMigrationController, "poll"> {
  return {
    poll: async () => {
      const timer = setTimeout(() => {
        console.error(`[account migration controller] ${role} pass exceeded its time cap`);
        if (role === "inventory") recordInventoryPass("time-cap", INVENTORY_PASS_CAP_MS);
        process.exit(75);
      }, INVENTORY_PASS_CAP_MS);
      timer.unref?.();
      try { return await controller.poll(); }
      finally { clearTimeout(timer); }
    },
  };
}

// Entries are two fixed-size digests. When evicted, a path is observed again
// on the next visit. The catalog belongs to the scan publisher, not this cache.
const INVENTORY_CACHE_LIMIT = 4_096;
const inventoryDigest = (input: string) => createHash("sha256").update(input).digest("base64url");

export function pagedInventoryPoll(registry: AgentRegistry,
  onTranscriptRead?: (pathname: string, complete: boolean) => void): () => Promise<void> {
  const acknowledged = new Map<string, { file: string; context: string }>();
  let contextCursor = 0;
  let revision: string | null = null;
  return async () => {
    const routing = registry.engineRoutingSnapshot();
    const nextRevision = JSON.stringify([accountsCollectionRevision(), routing.claude.activeAccountId, routing.codex.activeAccountId]);
    if (revision !== nextRevision) acknowledged.clear();
    revision = nextRevision;
    const startedAt = Date.now();
    let index = 0;
    let checkFrom = 0;
    const contextOf = (file: ControllerScan["files"][number], engine: "codex" | "claude") => {
      const { conversation, ...facts } = registry.inventoryPathFacts(engine, file.path, file.parent);
      return inventoryDigest(JSON.stringify([facts, conversation?.id, conversation?.turn,
        conversation?.generations.at(-1)?.id, conversation?.generations.at(-1)?.host]));
    };
    for await (const { rows, count } of inventoryCatalogPages()) {
      checkFrom = contextCursor % count;
      const work = [];
      for (const { file, firstNativePath } of rows) {
        const checkContext = (index++ - checkFrom + count) % count < INVENTORY_PAGE_SIZE;
        const engine = file.engine;
        if (engine !== "claude" && engine !== "codex") continue;
        const key = inventoryDigest(file.path);
        const signature = inventoryDigest(JSON.stringify([firstNativePath, inventoryFileSignature(file)]));
        const prior = acknowledged.get(key);
        if (prior?.file === signature && !checkContext) continue;
        const context = contextOf(file, engine);
        if (prior?.file === signature && prior.context === context) continue;
        work.push({ file, firstNativePath, engine, key, signature, context });
      }
      if (work.length === 0) continue;
      const completeReads = new Set<string>();
      await reconcilePagedMigrationInventory(registry, work.map(row => row.file), (pathname, complete) => {
        if (complete) completeReads.add(pathname);
        onTranscriptRead?.(pathname, complete);
      }, new Set(work.filter(row => row.firstNativePath).map(row => row.file.path)), startedAt);
      for (const { file, engine, key, signature, context } of work) {
        acknowledged.delete(key);
        // A concurrent write or a newly admitted identity is reconsidered.
        // A partial transcript read also stays eligible on the next visit.
        if (!completeReads.has(file.path) || context !== contextOf(file, engine)) continue;
        acknowledged.set(key, { file: signature, context });
        if (acknowledged.size > INVENTORY_CACHE_LIMIT) acknowledged.delete(acknowledged.keys().next().value!);
      }
    }
    contextCursor = checkFrom + INVENTORY_PAGE_SIZE;
  };
}

function catalogMaintenancePoll(registry: AgentRegistry): () => Promise<void> {
  let catalogDigest: string | null = null;
  return async () => {
    await reconcileInventoryCatalogRepairs(registry);
    const { files, complete } = await accountControllerScan();
    if (!complete) return;
    await reconcileAccountMigrationCycle(registry, null);
    await syncCompatibilityRouting(registry);
    await reconcileControllerTasks(registry, files);
    await reconcileHandoffConversationOwnershipCooperatively(registry);
    const hash = createHash("sha256");
    const routing = registry.engineRoutingSnapshot();
    hash.update(JSON.stringify([routing.claude.revision, routing.codex.revision]));
    for (const file of files) hash.update(inventoryFileSignature(file));
    const next = hash.digest("base64url");
    await reconcileFileControllers(files, { inventoryChanged: next !== catalogDigest });
    catalogDigest = next;
  };
}

function startInventoryController(registry: AgentRegistry): void {
  const controller = globalController.__llvAccountMigrationController ??= new AccountMigrationController(
    registry, null, registry.usesPagedInventory() ? pagedInventoryPoll(registry) : null,
  );
  globalController.__llvAccountMigrationStopPolling ??= pollAccountMigrationInventory(boundedPoll(controller), undefined, recordInventoryPass);
}

function inventoryWorkerLaunch(cwd = process.cwd()): { executable: string; workerPath: string } {
  const source = path.join(cwd, "src/lib/accountMigrationController.worker.ts");
  const bundled = path.join(cwd, ".next/server/account-migration-controller-worker.js");
  if (fs.existsSync(source) && fs.existsSync("/usr/local/bin/bun-container")) {
    return { executable: "/usr/local/bin/bun-container", workerPath: source };
  }
  if (fs.existsSync(bundled)) {
    const bun = process.versions.bun ? process.execPath : (process.env.LLV_BUN_EXECUTABLE || "bun");
    return { executable: bun, workerPath: bundled };
  }
  return { executable: process.execPath, workerPath: source };
}

type AccountWorkerRole = "inventory" | "catalog" | "reaper" | "quota";

function startAccountWorker(role: AccountWorkerRole): void {
  const running = globalController.__llvAccountMaintenanceWorkers ??= new Map();
  const restarts = globalController.__llvAccountMaintenanceRestarts ??= new Map();
  if (running.has(role) || restarts.has(role)) return;
  const launch = inventoryWorkerLaunch();
  const command = backgroundCommand(launch.executable, [launch.workerPath],
    { memoryMaxBytes: MIGRATION_RSS_CAP_BYTES + MAINTENANCE_SCOPE_ALLOWANCE_BYTES });
  const child = spawnViewerResidentWorker(command.command, command.args, {
    cwd: process.cwd(),
    env: {
      ...withoutUnsupportedApiCredentials(process.env),
      // Every maintenance sidecar keeps the existing non-serving authority.
      LLV_ACCOUNT_CONTROLLER_INVENTORY_WORKER: role === "quota" ? undefined : "1",
      LLV_ACCOUNT_CONTROLLER_QUOTA_WORKER: role === "quota" ? "1" : undefined,
      LLV_ACCOUNT_CONTROLLER_MAINTENANCE: role === "catalog" || role === "reaper" ? role : undefined,
    },
  });
  lowerSpawnedPriority(child);
  trackBackgroundWorker("account-migrations", child);
  running.set(role, child);
  let overMemory = false;
  const capped = (detail: Record<string, unknown>) => {
    overMemory = true;
    console.error(`[account migration controller] ${role} worker exceeded its memory cap`, detail);
    if (role === "inventory") recordInventoryPass("memory-cap");
  };
  const memory = child.pid === undefined ? undefined : watchProcessMemory(child.pid, MIGRATION_RSS_CAP_BYTES, rss => {
    capped({ rssMiB: Math.round(rss / 1024 ** 2) });
    child.kill("SIGKILL");
  }, { sample: async pid => (await processTreeUsage(pid))?.rssBytes ?? null });
  // 'close' also follows a failed spawn, where 'exit' may never fire.
  child.once("error", error => console.error(`[account migration controller] ${role} worker failed to start`, error));
  child.once("close", (code, signal) => {
    memory?.stop();
    if (!overMemory && endedByKernel(code, signal)) capped({ code, signal });
    if (running.get(role) !== child) return;
    running.delete(role);
    console.error(`[account migration controller] ${role} worker exited`, { code, signal });
    const timer = setTimeout(() => {
      restarts.delete(role);
      startAccountWorker(role);
    }, overMemory && role !== "quota" ? INVENTORY_MEMORY_RESTART_MS : INVENTORY_WORKER_RESTART_MS);
    timer.unref?.();
    restarts.set(role, timer);
  });
}

/**
 * The quota sidecar alone: it observes every account's usage on its own
 * cadence for the accounts panel, account selection and limits history.
 * Observation never moves work between accounts (its evaluations carry no
 * switch signature), so a Viewer that switched automatic account migration
 * off still starts it. Without it, from 2026-12-15 only the one account the
 * footer reads was ever sampled again.
 */
export function startAccountQuotaObserver(): void {
  startAccountWorker("quota");
}

/** Only the Viewer knows the state of adoption. Keep the cold catalog walk
 * out of its startup window, even across recoverable failures. A broken
 * adoption must not disable inventory indefinitely. */
export function scheduleInventoryAfterStartup(start: () => void,
  schedule: (run: () => void, delay: number) => void = (run, delay) => setTimeout(run, delay).unref()): void {
  const until = performance.now() + 180_000;
  const check = () => {
    const status = structuredStartupStatus();
    const left = until - performance.now();
    if (status && status.state !== "ready" && status.retryDisposition !== "stopped" && left > 0) {
      schedule(check, Math.min(INITIAL_INVENTORY_DELAY_MS, left));
    } else start();
  };
  check();
}

export async function startAccountMigrationController(): Promise<void> {
  await yieldToRuntime();
  const registry = agentRegistry();
  if (process.env.LLV_ACCOUNT_CONTROLLER_QUOTA_WORKER === "1") {
    reapCodexAppServersOnExit();
    globalController.__llvAccountQuotaStopPolling ??= pollAccountQuota(registry, new QuotaController(registry));
    return;
  }
  if (process.env.LLV_ACCOUNT_CONTROLLER_INVENTORY_WORKER === "1") {
    const maintenance = process.env.LLV_ACCOUNT_CONTROLLER_MAINTENANCE;
    if (maintenance === "catalog" || maintenance === "reaper") {
      const poll = maintenance === "catalog"
        ? (registry.usesPagedInventory() ? catalogMaintenancePoll(registry) : () => {
          const controller = globalController.__llvAccountMigrationController ??= new AccountMigrationController(registry, null);
          return controller.poll();
        }) : () => reaperMaintenancePoll(registry);
      globalController.__llvAccountMaintenanceStopPolling ??= pollAccountMigrationInventory(boundedPoll({ poll }, maintenance));
    } else {
      startInventoryController(registry);
    }
    return;
  }
  await withViewerOperation("registry.prepare", () => registry.prepareReadOnlySnapshot());
  const fastController = globalController.__llvAccountMigrationFastController ??= (() => {
    return new AccountMigrationController(registry, null, () => reconcileAccountMigrationCycle(registry, null));
  })();
  registerAccountMigrationTick(() => fastController.tick());
  void fastController.tick().catch((error) => {
    console.error("[account migration controller] initial durable reconciliation failed", error);
  });
  startAccountWorker("catalog");
  if (registry.usesPagedInventory()) {
    scheduleInventoryAfterStartup(() => startAccountWorker("inventory"));
    startAccountWorker("reaper");
  }
  startAccountWorker("quota");
}
