
// The vacuum child reuses this entry point in both source and bundle layouts.
// Dispatch before importing any host code or claiming host state.
const threadJournal = Bun.isMainThread ? undefined : (await import("node:worker_threads")).workerData?.journalVacuum;
if (threadJournal || process.argv[2] === "--journal-vacuum") {
  const filename = threadJournal ?? process.argv[3];
  if (!filename) throw new Error("runtime journal filename is required");
  const { supervisedJournalVacuum, vacuumRuntimeJournal } = await import("./journalVacuum");
  const parent = threadJournal ? undefined : process.argv[4];
  if (parent === "ipc") {
    await supervisedJournalVacuum(filename, import.meta.path);
  } else {
    // The host may have died before setpriv armed its parent-death signal.
    if (parent !== undefined && parent !== String(process.ppid)) throw new Error("journal vacuum host changed");
    vacuumRuntimeJournal(filename);
  }
  process.exit(0);
}

/* DELEGATUS_* folds into LLV_* ahead of every read of the environment below,
   the owner claim included (docs/design/rename-delegatus.md §5). */
await import("../../bin/envAlias.mjs");
const { discardUnsupportedApiCredentials } = await import("@/lib/environmentIsolation");
discardUnsupportedApiCredentials();

/* This process owns the stable listener and the release fence, so it is one of
   the two that may resolve the operator's state directory and run a
   state-mutating startup step (#1905). Claimed before the dynamic imports
   below reach `@/lib/configDir`; the env name is written out rather than
   imported because this entry keeps state-resolving modules behind dynamic
   imports. */
process.env.LLV_STATE_OWNER = "runtime-host";
delete process.env.DELEGATUS_STATE_OWNER;
/* The runtime spans Viewer releases. An inherited image PORT or Viewer
   revision would bind its consumers to a web generation they do not own.
   The stable listener uses LLV_VIEWER_PORT; state writes still wait for the
   current Viewer's activation and remain fenced throughout its handoff. */
delete process.env.PORT;
delete process.env.LLV_HOT_STATE_RELEASE_REVISION;
delete process.env.DELEGATUS_HOT_STATE_RELEASE_REVISION;

const { stateDir, statePath } = await import("@/lib/configDir");
const { agentRegistry } = await import("@/lib/agent/registry");
const { procBackend } = await import("@/lib/proc");
const { once } = await import("node:events");
const { createServerRuntimeConsumers } = await import("@/lib/runtime/serverConsumers");
const { requestPipelineTick } = await import("@/lib/pipelines/controllerSignal");
const { RuntimeHost, RuntimeHostFence } = await import("./host");
const { RuntimeJournal } = await import("./journal");
const { viewerLoopMonitor } = await import("@/lib/viewerLoopMonitor");
viewerLoopMonitor.start();
const { McpHealthProbeAdmissions } = await import("./mcpHealthProbeAdmission");
const { createLegacyRuntimeScheduler } = await import("./legacyScheduler");
const { serveRuntimeHost } = await import("./socket");
const { ViewerDeploymentCoordinator } = await import("./deployment");
const { HostCommandViewerDeploymentAdapter } = await import("./deploymentAdapter");
const {
  listenViewerEntry,
  readViewerGatewayConfig,
  serveViewerDeploymentProxy,
  serveViewerLocalEntry,
  VIEWER_GATEWAY_FILE,
  viewerReleaseCredentialResolver,
} = await import("./deploymentProxy");
const { recordViewerEntries, VIEWER_ENTRIES_FILE } = await import("./viewerEntries");
const { ReceiptSweepReporter, receiptSweepDebugEnabled } = await import("./receiptSweep");
const { maintainRuntimeJournal } = await import("./journalRetention");
const {
  inspectRuntimeJournalFreelist,
  runtimeJournalVacuumDue,
  spawnRuntimeJournalVacuum,
} = await import("./journalVacuum");
const {
  clearRuntimeHostHandoffIntentIfMatches,
  clearRuntimeHostRollbackIntent,
  clearRuntimeHostRollbackTarget,
  currentRuntimeHostGeneration,
  readRuntimeHostHandoffIntent,
  readRuntimeHostRollbackIntent,
  RUNTIME_HOST_CONTAINER_ENV,
  RUNTIME_HOST_IMAGE_ENV,
  RUNTIME_HOST_REVISION_ENV,
  runtimeHostHandoffIntentFile,
  runtimeHostRollbackIntentFile,
  runtimeHostRollbackTargetFile,
} = await import("./hostRelease");
const { acquireRuntimeHostFence, runtimeHostFenceWaitPlan } = await import("./fenceWait");
const {
  runtimeHostGenerationFromEnvironment,
  RuntimeHostStartupStore,
} = await import("./runtimeHostStartup");
const {
  completeRuntimeHostRollback,
  resumeRuntimeHostRollback,
  runtimeHostRollbackDeploymentUpdate,
} = await import("./hostRollback");

const { runtimeHostActivationRefusal } = await import("@/lib/runtime/flags");

const { defaultRuntimeHostEndpoint, runtimeHostFencePath } = await import("@/lib/runtime/localEndpoint");
/* One local endpoint: a Unix socket path on POSIX, a named pipe on Windows.
   The fence is a real file on both, so on Windows it cannot be derived from the
   endpoint by appending `.lock` — the CLI hands it over explicitly, and a host
   started without one falls back to the state directory. */
const defaultEndpoint = defaultRuntimeHostEndpoint(stateDir());
const socketPath = process.env.LLV_RUNTIME_HOST_SOCKET || defaultEndpoint.socketPath;
/* A started runtime-host is always an events host. The guard survives; it keys
   on the same reader the viewer uses, so a deployment that merely drops the
   variable no longer gets a viewer that believes events are live and a host
   that exits at boot. Only the explicit rollback refuses. */
const activationRefusal = runtimeHostActivationRefusal();
if (activationRefusal) throw new Error(activationRefusal);
if (process.env.LLV_RUNTIME_LEGACY_SCHEDULER === "1" && process.env.LLV_ACCOUNT_CONTROLLER_DISABLED !== "1") {
  throw new Error("runtime legacy scheduler requires LLV_ACCOUNT_CONTROLLER_DISABLED=1 to preserve single-writer reconciliation");
}
const fence = new RuntimeHostFence(
  process.env.LLV_RUNTIME_HOST_FENCE?.trim() || runtimeHostFencePath(socketPath, stateDir()),
);
const bootContainer = process.env[RUNTIME_HOST_CONTAINER_ENV];
const processStartIdentity = procBackend.processIdentity(process.pid);
if (!processStartIdentity) throw new Error("runtime-host process start identity is unavailable");
const trackedStartupGeneration = process.env[RUNTIME_HOST_IMAGE_ENV]
  && process.env[RUNTIME_HOST_REVISION_ENV]
  && bootContainer
  ? runtimeHostGenerationFromEnvironment(process.env)
  : {
    image: "legacy-untracked",
    revision: "legacy-untracked",
    container: `legacy-runtime-host-${process.pid}`,
  };
const startup = new RuntimeHostStartupStore(
  process.env.LLV_RUNTIME_HOST_STARTUP_TARGET
    || statePath("runtime-host-startup", `${trackedStartupGeneration.container}.json`),
  {
    generation: trackedStartupGeneration,
    pid: process.pid,
    startIdentity: processStartIdentity,
  },
);
startup.begin();
async function docker(argv: string[]): Promise<string> {
  const child = Bun.spawn(["docker", ...argv], { stdout: "pipe", stderr: "pipe", env: process.env });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error((stderr.trim() || "docker command failed").slice(0, 1_000));
  return stdout.trim();
}
async function dockerAbsentOkay(argv: string[]): Promise<void> {
  try { await docker(argv); }
  catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (!/No such container|No such object/i.test(message)) throw error;
  }
}
const rollbackIntent = readRuntimeHostRollbackIntent(runtimeHostRollbackIntentFile());
const rollbackGeneration = rollbackIntent
  ? runtimeHostGenerationFromEnvironment(process.env)
  : null;
const rollbackResumed = rollbackGeneration
  ? await resumeRuntimeHostRollback(rollbackGeneration, {
    readIntent: () => readRuntimeHostRollbackIntent(runtimeHostRollbackIntentFile()),
    disableActiveRestart: (container) => dockerAbsentOkay(["container", "update", "--restart", "no", container]),
    stopActive: (container) => dockerAbsentOkay(["container", "stop", "--time", "40", container]),
  })
  : false;
/* #518: a staged successor generation boots while its predecessor still holds
   the singleton fence, and must wait for the predecessor's graceful exit
   instead of failing its container. Ordinary boots keep the immediate throw.
   #1216: a successor parked by an operator bootstrap waits without a deadline,
   because nothing has asked its predecessor to exit yet. Either wait names
   what it is waiting for and how long it has waited. */
const waitPlan = runtimeHostFenceWaitPlan(process.env);
const { activateParkedHost, parkedActivationFile } = await import("./parkedActivation");
const activationFile = waitPlan.parked && bootContainer && process.platform === "linux"
  ? parkedActivationFile(bootContainer) : null;
await acquireRuntimeHostFence({
  acquire: () => {
    if (!activationFile) return fence.acquire();
    const releaseActivation = activateParkedHost(activationFile, () => fence.acquire());
    process.once("exit", releaseActivation);
  },
  plan: waitPlan,
  // A staged successor takes over an entry its predecessor has just closed.
  // Bound the retry contribution to that transfer independently of history.
  pollMs: 25,
  container: process.env[RUNTIME_HOST_CONTAINER_ENV],
  report: (line) => console.error(line),
});
startup.record("fence-acquired");
/* While no Viewer claims external relay requests (a release succession, a
   Viewer restart), this host claims them and declines each one busy with the
   reason, so none waits out the relay service's window in silence
   (docs/design/relay-request-deadline.md §4.5). It runs beside everything
   below and can never stop this host: it catches its own failures. */
const relayStandby = new AbortController();
const relayStandbyDone = import("@/lib/externalRelay/standby")
  .then(standby => standby.startRelayStandby(relayStandby))
  .catch(error => console.error("[relay standby] unavailable", error instanceof Error ? error.name : "unknown"));
// A claim can arrive during journal recovery, before the socket is ready.
let shutdownReady = false;
function requestStop() {
  relayStandby.abort();
  if (shutdownReady) stop();
}
process.on("SIGINT", requestStop);
process.on("SIGTERM", requestStop);
// Capture this container's identity independently of the shared release target.
const bootGeneration = currentRuntimeHostGeneration();
const { performanceProcess } = await import("@/lib/performanceSpans");
performanceProcess.revision = bootGeneration.revision && /^[a-f0-9]{7,40}$/.test(bootGeneration.revision) ? bootGeneration.revision : null;
const deploymentsEnabled = process.env.LLV_VIEWER_DEPLOYMENTS === "1";
const deploymentAdapterPath = deploymentsEnabled
  ? process.env.LLV_VIEWER_DEPLOY_ADAPTER?.trim() || "/app/scripts/runtime-host-viewer-adapter.ts"
  : undefined;
if (deploymentsEnabled && !deploymentAdapterPath) {
  throw new Error("LLV_VIEWER_DEPLOY_ADAPTER is required when Viewer deployments are enabled");
}
const viewerReleaseTarget = process.env.LLV_VIEWER_DEPLOY_TARGET || statePath("viewer-release.json");
const viewerFrontPort = Number(process.env.LLV_VIEWER_PORT || 8898);
/* #1547: a gateway file in the state directory makes the stable port the
   local entry and binds the authenticated remote entry beside it. Which kind
   of listener the stable port is gets decided here, once; whether the local
   entry vouches is the file's `localEntry`, read per request. No file, or a
   file that is not a configuration, is the raw pipe as before. */
const viewerGatewayFile = statePath(VIEWER_GATEWAY_FILE);
const viewerGateway = deploymentAdapterPath ? readViewerGatewayConfig(viewerGatewayFile, viewerFrontPort) : null;
if (viewerGateway?.problem) {
  console.error(`[runtime host] viewer gateway ${viewerGatewayFile} ignored, stable listener stays the plain pipe: ${viewerGateway.problem}`);
}
const viewerGatewayConfig = viewerGateway?.present && viewerGateway.problem === null ? viewerGateway.config : null;
const deploymentProxy = !deploymentAdapterPath
  ? null
  : viewerGatewayConfig
    ? serveViewerLocalEntry(viewerReleaseTarget, viewerFrontPort, "127.0.0.1", {
      deferListen: true,
      gatewayFile: viewerGatewayFile,
      releaseCredential: viewerReleaseCredentialResolver(stateDir(), process.env),
      report: (line) => console.error(line),
    })
    : serveViewerDeploymentProxy(viewerReleaseTarget, viewerFrontPort, "127.0.0.1", { deferListen: true });
const remoteEntryProxy = viewerGatewayConfig?.remoteEntryPort
  ? serveViewerDeploymentProxy(viewerReleaseTarget, viewerGatewayConfig.remoteEntryPort, "127.0.0.1", { deferListen: true })
  : null;
/* The remote entry failing to bind must not take down the host that owns the
   stable port and every agent behind it: the tailnet fails closed instead. */
remoteEntryProxy?.on("error", (error) => {
  console.error(`[runtime host] viewer gateway remote entry 127.0.0.1:${viewerGatewayConfig?.remoteEntryPort} is unavailable, tailnet access fails closed: ${error.message}`);
});
/* What actually listens, for whoever points something at these entries (the
   phone step's tailnet mapping, #2024): a release container is told neither
   port, and the gateway file may change after this read. Rewritten as each
   listener comes up; a remote entry that never binds is recorded as absent. */
const recordBoundViewerEntries = () => {
  if (!deploymentProxy?.listening) return;
  try {
    recordViewerEntries(statePath(VIEWER_ENTRIES_FILE), {
      stablePort: viewerFrontPort,
      stableEntry: viewerGatewayConfig ? "local-entry" : "pipe",
      remoteEntryPort: remoteEntryProxy?.listening ? viewerGatewayConfig?.remoteEntryPort ?? null : null,
    });
  } catch (error) {
    console.error(`[runtime host] could not record the bound viewer entries: ${error instanceof Error ? error.message : String(error)}`);
  }
};
deploymentProxy?.once("listening", recordBoundViewerEntries);
remoteEntryProxy?.once("listening", recordBoundViewerEntries);
if (viewerGatewayConfig) {
  console.error(`[runtime host] viewer gateway: local entry 127.0.0.1:${viewerFrontPort} is ${viewerGatewayConfig.localEntry} at boot (re-read per request); remote entry ${viewerGatewayConfig.remoteEntryPort ? `127.0.0.1:${viewerGatewayConfig.remoteEntryPort}` : "none"}`);
}
if (deploymentProxy) {
  await listenViewerEntry(deploymentProxy, viewerFrontPort);
  startup.stableEntryListening();
}
if (remoteEntryProxy && viewerGatewayConfig?.remoteEntryPort) {
  void listenViewerEntry(remoteEntryProxy, viewerGatewayConfig.remoteEntryPort).catch(() => { /* remote entry fails closed */ });
}

const journalFilename = process.env.LLV_RUNTIME_JOURNAL || statePath("runtime-events.sqlite");
const journal = await RuntimeJournal.open(journalFilename, { onStartupProgress: (progress) => startup.progress(progress) });
if (rollbackResumed && !journal.isWritable()) {
  throw new Error("runtime-host rollback cannot complete while the deployment journal is read-only");
}
const hostEpoch = journal.isWritable() ? journal.claimHostEpoch() : journal.snapshot().runtime.hostEpoch;
startup.bindHostEpoch(hostEpoch);
startup.record("journal-open");
if (journal.isWritable() && rollbackResumed && rollbackIntent) {
  const activeDeployment = journal.activeViewerDeployment();
  if (activeDeployment) {
    const update = runtimeHostRollbackDeploymentUpdate(activeDeployment, rollbackIntent);
    if (update) journal.updateViewerDeployment(activeDeployment.deploymentId, update);
  }
}
if (rollbackResumed && rollbackGeneration) {
  await completeRuntimeHostRollback(rollbackGeneration, {
    readIntent: () => readRuntimeHostRollbackIntent(runtimeHostRollbackIntentFile()),
    readHandoffIntent: () => readRuntimeHostHandoffIntent(runtimeHostHandoffIntentFile()),
    removeFailed: (container) => dockerAbsentOkay(["container", "rm", "-f", container]),
    clearTarget: () => clearRuntimeHostRollbackTarget(runtimeHostRollbackTargetFile()),
    clearHandoffIntent: (intent) => clearRuntimeHostHandoffIntentIfMatches(
      intent,
      runtimeHostHandoffIntentFile(),
    ),
    clearIntent: () => clearRuntimeHostRollbackIntent(runtimeHostRollbackIntentFile()),
  });
}
/* Capture this generation after the fence; the staged process initially sees
   its predecessor record while waiting. Later deployments require a successor. */
const mcpHealthProbeAdmissions = new McpHealthProbeAdmissions();
const deploymentAdapter = deploymentAdapterPath
  ? HostCommandViewerDeploymentAdapter.fromExecutable(deploymentAdapterPath, { mcpHealthProbeAdmissions })
  : undefined;
if (deploymentAdapter && bootGeneration.image && bootGeneration.revision && bootContainer) {
  await deploymentAdapter.completeRuntimeHostHandoff({
    image: bootGeneration.image,
    revision: bootGeneration.revision,
    container: bootContainer,
  });
}
startup.record("handoff-cleanup-complete");
const deployments = deploymentAdapter
  ? new ViewerDeploymentCoordinator(
    journal,
    deploymentAdapter,
    { pid: process.pid, startIdentity: procBackend.processIdentity(process.pid) },
    {
      hostGeneration: () => bootGeneration,
      onHostHandoff: (context) => handOffToStagedSuccessor(context),
    },
  )
  : undefined;
const host = new RuntimeHost(
  journal,
  createServerRuntimeConsumers(),
  deployments,
  undefined,
  requestPipelineTick,
  mcpHealthProbeAdmissions,
  () => startup.readyEvidence(),
);
if (journal.isWritable()) await host.recoverConsumers();
startup.record("consumers-recovered");
const server = serveRuntimeHost(socketPath, host);
await once(server, "listening");
startup.record("socket-listening");
startup.record("ready");
if (journal.isWritable() && deployments) await deployments.recover();
const legacyScheduler = process.env.LLV_RUNTIME_LEGACY_SCHEDULER === "1" ? createLegacyRuntimeScheduler(journal) : null;
const legacyTimer = legacyScheduler ? setInterval(() => {
  void legacyScheduler.runDue().catch(() => console.error("[runtime scheduler] tick failed; next tick will retry"));
}, 1_000) : null;
/* Producer-receipt retention runs on wall clock, not on append traffic, so a
   quiet journal still drains its backlog. Each tick is bounded inside
   maintainProducerReceipts; the multi-week legacy accumulation drains across
   ticks while the sweep itself never blocks the socket loop noticeably. The
   reporter keeps the ten-second cadence out of the log stream (#1216). */
const receiptSweepReporter = new ReceiptSweepReporter({ debug: receiptSweepDebugEnabled() });
const receiptSweepTimer = journal.isWritable() ? setInterval(() => viewerLoopMonitor.run("runtime-journal.receipt-sweep", () => {
  if (!journal.isWritable()) return;
  try {
    const line = receiptSweepReporter.record(journal.maintainProducerReceipts(), Date.now());
    if (line) console.error(line);
  } catch (error) {
    console.error(`[runtime journal] receipt sweep failed; next tick will retry: ${error instanceof Error ? error.message : String(error)}`);
  }
}), 10_000) : null;

const JOURNAL_MAINTENANCE_INTERVAL_MS = 60_000;
const JOURNAL_VACUUM_RETRY_MS = 60 * 60 * 1_000;
let journalVacuumRunning = false;
let lastJournalVacuumAttemptAt = 0;
const journalMaintenanceTimer = journal.isWritable() ? setInterval(() => {
  if (!journal.isWritable()) return;
  try {
    const effects = maintainRuntimeJournal(journal, agentRegistry);
    if (effects.settled > 0) {
      console.error(`[runtime journal] stale effect sweep settled ${effects.settled} of ${effects.scanned} pending spawn/kill effects`);
    }
  } catch (error) {
    console.error(`[runtime journal] stale effect sweep failed closed; next tick will retry: ${error instanceof Error ? error.message : String(error)}`);
  }

  const now = Date.now();
  if (journalVacuumRunning || now - lastJournalVacuumAttemptAt < JOURNAL_VACUUM_RETRY_MS) return;
  try {
    const before = inspectRuntimeJournalFreelist(journalFilename);
    if (!runtimeJournalVacuumDue(before, now)) return;
    journalVacuumRunning = true;
    lastJournalVacuumAttemptAt = now;
    void spawnRuntimeJournalVacuum(journalFilename, import.meta.path)
      .then(() => {
        const after = inspectRuntimeJournalFreelist(journalFilename);
        console.error(`[runtime journal] vacuum reclaimed ${Math.max(0, before.freelistPages - after.freelistPages)} pages; ${after.freelistPages} free pages remain`);
      })
      .catch((error: unknown) => {
        console.error(`[runtime journal] vacuum failed; next hourly attempt may retry: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => { journalVacuumRunning = false; });
  } catch (error) {
    lastJournalVacuumAttemptAt = now;
    console.error(`[runtime journal] freelist inspection failed; next hourly attempt may retry: ${error instanceof Error ? error.message : String(error)}`);
  }
}, JOURNAL_MAINTENANCE_INTERVAL_MS) : null;

const HANDOFF_EXIT_GRACE_MS = 30_000;
let handoffStarted = false;
let stopping = false;
function stop(): void {
  if (stopping) return;
  stopping = true;
  relayStandby.abort();
  if (legacyTimer) clearInterval(legacyTimer);
  if (receiptSweepTimer) clearInterval(receiptSweepTimer);
  if (journalMaintenanceTimer) clearInterval(journalMaintenanceTimer);
  // Drain sockets and relay leases concurrently. The handoff grace bounds
  // socket clients only. The relay has its own claim and delivery timeouts.
  const closed = new Promise<void>(resolve => {
    server.close(() => resolve());
    if (handoffStarted) setTimeout(resolve, HANDOFF_EXIT_GRACE_MS).unref();
  });
  void Promise.all([closed, relayStandbyDone]).then(() => {
    viewerLoopMonitor.stop();
    try { journal.close(); }
    catch (error) {
      console.error("[runtime host] journal close failed", error instanceof Error ? error.name : "unknown");
      process.exitCode = 1;
    }
    deploymentProxy?.close();
    remoteEntryProxy?.close();
    fence.release();
    if (handoffStarted) process.exit(0);
  });
}
shutdownReady = true;
if (relayStandby.signal.aborted) stop();

/* #618: a deployment driven by a predecessor adapter promotes this generation
   without publishing its matching MCP runtime, so this boot is the first
   process that can repair it. The probe runs against the socket server above,
   so it starts only once that is serving; staging copies a package tree, so it
   runs off the boot path rather than delaying the scheduler and the signal
   handlers. A failed reconcile restores the previous target adapter-side and
   leaves the host running on the runtime that is already published. */
if (deploymentAdapter && deployments && bootGeneration.revision) {
  const revision = bootGeneration.revision;
  void (async () => {
    const reconciliation = await deploymentAdapter.reconcileMcpRuntime(revision);
    if (reconciliation && journal.isWritable()) deployments.recordMcpRuntimeReconciliation(reconciliation);
  })().catch((error: unknown) => {
    console.error(`[runtime host] MCP runtime reconcile for ${revision} failed; the published runtime is unchanged: ${error instanceof Error ? error.message : String(error)}`);
  });
}

/* #518 generation handoff. Invoked only after the successor container from
   the deployed candidate image is durably staged: dockerd owns it with a
   restart policy, it is waiting on the singleton fence, and this container's
   restart policy is already disabled — so this exit cannot resurrect the
   stale image and is never a same-image self-restart. Draining the socket
   server first lets in-flight requests finish; the journal closes through the
   normal graceful path and the successor recovers the durable queue. Engine
   hosts live in Viewer processes and are never signalled. */
function handOffToStagedSuccessor(context: { deploymentId: string; revision: string; successor: { image: string } }): void {
  if (handoffStarted) return;
  handoffStarted = true;
  console.error(`[runtime host] deployment ${context.deploymentId} staged successor ${context.successor.image} (${context.revision}); handing off this generation`);
  stop();
}
