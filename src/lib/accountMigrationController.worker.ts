import { exitWhenViewerOwnershipEnds, viewerWorkerOwnsRelease } from "./viewerWorkerLifecycle";

exitWhenViewerOwnershipEnds();

const quotaBootId = process.env.LLV_ACCOUNT_QUOTA_PASS;
if (quotaBootId) {
  const { prepareQuotaWorkerProcess, quotaWorkerExitCode, withQuotaRefreshOwnership } = await import("./accounts/migration/quotaRefresh");
  await prepareQuotaWorkerProcess();
  const { QuotaController } = await import("./accounts/migration/quotaController");
  const { agentRegistry } = await import("./agent/registry");
  const code = await withQuotaRefreshOwnership(async () => {
    const registry = agentRegistry();
    const controller = new QuotaController(registry, undefined, quotaBootId);
    const { runQuotaPass } = await import("./accounts/migration/controller");
    const results = await runQuotaPass(registry, controller);
    // The rollback mirror of the "read" backend mode; a no-op on sqlite.
    if (viewerWorkerOwnsRelease()) registry.checkpointRollbackMirror();
    return quotaWorkerExitCode(results);
  });
  process.exit(code);
}

const { startAccountMigrationController } = await import("./accounts/migration/controller");

await startAccountMigrationController();

// Controller timers are deliberately unref'ed in the Viewer process. This
// sidecar owns the periodic inventory, so it keeps one lightweight reference
// until its container generation exits.
setInterval(() => undefined, 60_000);
