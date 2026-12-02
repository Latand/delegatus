import { exitWhenViewerOwnershipEnds, viewerWorkerOwnsRelease } from "./viewerWorkerLifecycle";

exitWhenViewerOwnershipEnds();

const quotaBootId = process.env.LLV_ACCOUNT_QUOTA_PASS;
if (quotaBootId) {
  const { QuotaController } = await import("./accounts/migration/quotaController");
  const { withQuotaRefreshOwnership } = await import("./accounts/migration/quotaRefresh");
  const { agentRegistry } = await import("./agent/registry");
  const success = await withQuotaRefreshOwnership(async () => {
    const registry = agentRegistry();
    const controller = new QuotaController(registry, undefined, quotaBootId);
    const results = await Promise.allSettled((["claude", "codex", "copilot", "antigravity"] as const)
      .map(engine => controller.refresh(engine, viewerWorkerOwnsRelease)));
    if (viewerWorkerOwnsRelease()) registry.checkpointRollbackMirror();
    return results.every(result => result.status === "fulfilled" && result.value);
  });
  process.exit(success ? 0 : 1);
}

const { startAccountMigrationController } = await import("./accounts/migration/controller");

await startAccountMigrationController();

// Controller timers are deliberately unref'ed in the Viewer process. This
// sidecar owns the periodic inventory, so it keeps one lightweight reference
// until its container generation exits.
setInterval(() => undefined, 60_000);
