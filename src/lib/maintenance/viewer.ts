import { withoutUnsupportedApiCredentials } from "@/lib/environmentIsolation";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { activeClaudeAccountId, setActiveClaudeAccount } from "@/lib/accounts/claude";
import { activeCodexAccountId, codexAccountsMutationLocked, listCodexAccounts, setActiveCodexAccount, setCodexAccountLoginPane } from "@/lib/accounts/codex";
import { managedCodexRuntime } from "@/lib/accounts/codexRuntime";
import { withAccountMutationLockAsync } from "@/lib/accounts/accountMutation";
import { agentRegistry, type AgentRegistry } from "@/lib/agent/registry";
import { yieldToRuntime } from "@/lib/cooperative";
import { createHash } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { loadFlows } from "@/lib/flows/store";
import { reconcileHandoffConversationOwnershipCooperatively } from "@/lib/handoffLineage";
import { listFilesWithProjectCatalog, reconcileFileControllers } from "@/lib/scanner";
import { persistedFileScanSnapshot } from "@/lib/scanner/scanCache";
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
import { QuotaSampler } from "@/lib/accounts/quotaSampler";
import { startDeliveryRecovery } from "@/lib/runtime/deliveryRecovery";

const INITIAL_MAINTENANCE_DELAY_MS = 1_000;
const MAINTENANCE_WORKER_RESTART_MS = 1_000;

// Read persisted routing only. Provider discovery stays outside the account lock.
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

type ControllerScan = Awaited<ReturnType<typeof listFilesWithProjectCatalog>>;
async function reconcileHeadlessReviewers(): Promise<void> {
  try {
    const report = await runHeadlessProcessReaper({ flows: loadFlows() });
    if (report.signaled > 0) console.warn(`[headless process reaper] terminated ${report.signaled} stale process group(s)`);
  } catch (error) {
    console.error("[headless process reaper] reconciliation failed", error);
  }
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

function inventoryFileSignature(file: ControllerScan["files"][number]): string {
  return JSON.stringify([file.path, file.engine, file.parent, file.size, file.mtime,
    file.activity, file.activityReason, file.proc, file.pid, file.derivationComplete,
    Boolean(file.rateLimit), file.cwd, file.launchModel, file.model, file.effort,
    file.title, file.project, file.goal, file.plan, file.nativeForkSourceThreadId,
    file.sessionStartedAt]);
}

const globalController = globalThis as unknown as {
  __llvAccountMaintenanceWorkers?: Map<AccountWorkerRole, ChildProcess>;
  __llvAccountMaintenanceRestarts?: Map<AccountWorkerRole, ReturnType<typeof setTimeout>>;
  __llvAccountMaintenanceStopPolling?: () => void;
};

/** Space polls from completion so a slow pass always yields a full idle
    interval, even when it ran longer than the polling period (#1983). */
export function scheduleMaintenance(
  controller: { poll(): Promise<void> },
  schedule: (run: () => void, delayMs: number) => () => void = (run, delayMs) => {
    const timer = setTimeout(run, delayMs);
    timer.unref?.();
    return () => clearTimeout(timer);
  },
  report: (outcome: "done" | "failed", durationMs: number) => void = () => {},
): () => void {
  let stopped = false;
  let cancel = () => {};
  const run = () => {
    const startedAt = Date.now();
    let outcome: "done" | "failed" = "done";
    void controller.poll().catch(error => {
      outcome = "failed";
      console.error("[viewer maintenance] durable reconciliation tick failed", error);
    }).finally(() => {
      report(outcome, Date.now() - startedAt);
      if (!stopped) cancel = schedule(run, 60_000);
    });
  };
  cancel = schedule(run, INITIAL_MAINTENANCE_DELAY_MS);
  return () => { stopped = true; cancel(); };
}

/** A poll still running after this long ends the sidecar. */
const MAINTENANCE_PASS_CAP_MS = 30 * 60_000;
/** A sidecar ended at its memory cap waits this long before a fresh one. */
const MAINTENANCE_MEMORY_RESTART_MS = 15 * 60_000;

function recordMaintenancePass(outcome: PassOutcome, durationMs?: number): void {
  recordPass("account-migrations", { at: new Date().toISOString(), outcome, removed: 0, errors: outcome === "done" ? 0 : 1,
    ...(durationMs === undefined ? {} : { durationMs }) }, { backoff: false });
}

/** A stuck poll ends this sidecar. The Viewer starts a fresh one, and the
    durable reconciliation resumes from its stored position. */
function boundedPoll(controller: { poll(): Promise<void> }, role: AccountWorkerRole): { poll(): Promise<void> } {
  return {
    poll: async () => {
      const timer = setTimeout(() => {
        console.error(`[viewer maintenance] ${role} pass exceeded its time cap`);
        recordMaintenancePass("time-cap", MAINTENANCE_PASS_CAP_MS);
        process.exit(75);
      }, MAINTENANCE_PASS_CAP_MS);
      timer.unref?.();
      try { return await controller.poll(); }
      finally { clearTimeout(timer); }
    },
  };
}

function workerLaunch(cwd = process.cwd()): { executable: string; workerPath: string } {
  const source = path.join(cwd, "src/lib/viewerMaintenance.worker.ts");
  const bundled = path.join(cwd, ".next/server/viewer-maintenance-worker.js");
  if (fs.existsSync(source) && fs.existsSync("/usr/local/bin/bun-container")) {
    return { executable: "/usr/local/bin/bun-container", workerPath: source };
  }
  if (fs.existsSync(bundled)) {
    const bun = process.versions.bun ? process.execPath : (process.env.LLV_BUN_EXECUTABLE || "bun");
    return { executable: bun, workerPath: bundled };
  }
  return { executable: process.execPath, workerPath: source };
}

type AccountWorkerRole = "catalog" | "reaper" | "quota";

function startAccountWorker(role: AccountWorkerRole): void {
  const running = globalController.__llvAccountMaintenanceWorkers ??= new Map();
  const restarts = globalController.__llvAccountMaintenanceRestarts ??= new Map();
  if (running.has(role) || restarts.has(role)) return;
  const launch = workerLaunch();
  const command = backgroundCommand(launch.executable, [launch.workerPath],
    { memoryMaxBytes: MIGRATION_RSS_CAP_BYTES + MAINTENANCE_SCOPE_ALLOWANCE_BYTES });
  const child = spawnViewerResidentWorker(command.command, command.args, {
    cwd: process.cwd(),
    env: {
      ...withoutUnsupportedApiCredentials(process.env),
      // Every maintenance sidecar keeps the existing non-serving authority.
      LLV_ACCOUNT_CONTROLLER_INVENTORY_WORKER: role === "quota" ? undefined : "1",
      LLV_ACCOUNT_CONTROLLER_MAINTENANCE: role,
    },
  });
  lowerSpawnedPriority(child);
  trackBackgroundWorker("account-migrations", child);
  running.set(role, child);
  let overMemory = false;
  const capped = (detail: Record<string, unknown>) => {
    overMemory = true;
    console.error(`[viewer maintenance] ${role} worker exceeded its memory cap`, detail);
    recordMaintenancePass("memory-cap");
  };
  const memory = child.pid === undefined ? undefined : watchProcessMemory(child.pid, MIGRATION_RSS_CAP_BYTES, rss => {
    capped({ rssMiB: Math.round(rss / 1024 ** 2) });
    child.kill("SIGKILL");
  }, { sample: async pid => (await processTreeUsage(pid))?.rssBytes ?? null });
  // 'close' also follows a failed spawn, where 'exit' may never fire.
  child.once("error", error => console.error(`[viewer maintenance] ${role} worker failed to start`, error));
  child.once("close", (code, signal) => {
    memory?.stop();
    if (!overMemory && endedByKernel(code, signal)) capped({ code, signal });
    if (running.get(role) !== child) return;
    running.delete(role);
    console.error(`[viewer maintenance] ${role} worker exited`, { code, signal });
    const timer = setTimeout(() => {
      restarts.delete(role);
      startAccountWorker(role);
    }, overMemory && role !== "quota" ? MAINTENANCE_MEMORY_RESTART_MS : MAINTENANCE_WORKER_RESTART_MS);
    timer.unref?.();
    restarts.set(role, timer);
  });
}


const maintenance = {
  scan: persistedFileScanSnapshot, reconcileControllerTasks, syncCompatibilityRouting,
  handoffs: reconcileHandoffConversationOwnershipCooperatively, files: reconcileFileControllers,
  reconcileAccountLogins, reconcileHeadlessReviewers, publishPagedReaperReport,
  reconcileReaperRegistry, runReaperCycle,
};

/** The two workers own disjoint jobs. A missing catalog never delays the paged reaper. */
export function maintenancePoll(registry: AgentRegistry, role: "catalog" | "reaper", overrides: Partial<typeof maintenance> = {}) {
  const ports = { ...maintenance, ...overrides };
  let digest: string | null = null;
  return async () => {
    const run = async (label: string, job: () => Promise<unknown>) => {
      try { await job(); }
      catch (error) { console.error("[viewer maintenance]", label, error); }
    };
    if (role === "reaper") {
      await run("headless reaper", ports.reconcileHeadlessReviewers);
      await run("account logins", ports.reconcileAccountLogins);
      if (registry.usesPagedInventory()) {
        await run("reaper report", () => ports.publishPagedReaperReport(registry));
        await ports.reconcileReaperRegistry(registry, Date.now());
      } else {
        const scan = ports.scan();
        // runReaperCycle includes registry reconciliation.
        if (scan?.complete) await ports.runReaperCycle({ registry, files: scan.files });
      }
      return;
    }
    await run("routing", () => ports.syncCompatibilityRouting(registry));
    const scan = ports.scan();
    if (!scan?.complete) return;
    const { files } = scan;
    await run("tasks", () => ports.reconcileControllerTasks(registry, files));
    await run("handoffs", () => ports.handoffs(registry));
    const hash = createHash("sha256");
    const routing = registry.engineRoutingSnapshot();
    hash.update(JSON.stringify([routing.claude.revision, routing.codex.revision]));
    for (const file of files) hash.update(inventoryFileSignature(file));
    const next = hash.digest("base64url");
    await ports.files(files, { inventoryChanged: next !== digest });
    digest = next;
  };
}

function sampleLimits(registry: AgentRegistry) {
  const sampler = new QuotaSampler(registry);
  return async () => {
    const deadline = performance.now() + 20_000;
    const readings = await Promise.allSettled((["claude", "codex", "copilot", "antigravity"] as const)
      .map(engine => sampler.tick(engine, () => deadline - performance.now())));
    for (const result of readings) if (result.status === "rejected") console.error("[quota sample]", result.reason);
  };
}

/** The sidecars the Viewer starts. A capture, profiling or performance
    harness that wants no provider probes sets LLV_ACCOUNT_QUOTA_DISABLED=1
    and gets no limits sampler; every other sidecar still runs. */
export function maintenanceWorkerRoles(env: Readonly<Record<string, string | undefined>> = process.env): AccountWorkerRole[] {
  return env.LLV_ACCOUNT_QUOTA_DISABLED === "1" ? ["catalog", "reaper"] : ["catalog", "reaper", "quota"];
}

export async function startViewerMaintenance(): Promise<void> {
  await yieldToRuntime();
  const registry = agentRegistry();
  const role = process.env.LLV_ACCOUNT_CONTROLLER_MAINTENANCE;
  if (role === "catalog" || role === "reaper" || role === "quota") {
    const poll = role === "quota" ? sampleLimits(registry) : maintenancePoll(registry, role);
    globalController.__llvAccountMaintenanceStopPolling ??= scheduleMaintenance(boundedPoll({ poll }, role),
      undefined, recordMaintenancePass);
    return;
  }
  await withViewerOperation("registry.prepare", () => registry.prepareReadOnlySnapshot());
  startDeliveryRecovery(registry);
  for (const worker of maintenanceWorkerRoles()) startAccountWorker(worker);
}
