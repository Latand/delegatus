import { answerBackupWorkerRequest, type BackupWorkerRequest } from "./state/durability";

/* One state database backup or activation pass off the Viewer's thread:
   reads a request on stdin and writes a final JSON verdict on stdout.
   Activation can stream completed database checks before the verdict. */

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => { input += chunk; });
process.stdin.on("end", async () => {
  const request = JSON.parse(input) as BackupWorkerRequest;
  if (request.operation === "retirement-guard") {
    const { runManagedRetirementGuard } = await import("./state/managedRetirementGuard");
    await runManagedRetirementGuard(request.stateDirectory, request.revision!, request.owner!);
    return;
  }
  if (request.operation === "worktree-recovery") {
    const { withStateMutationActivation } = await import("./state/stateMutationBarrier");
    const { runWorktreeRecoveryAtStartup } = await import("./projects/worktreeBackfill");
    const recovery = await withStateMutationActivation(() => runWorktreeRecoveryAtStartup());
    process.stdout.write(`${JSON.stringify({ outcomes: [], worktreeRecoveryFinished: true, worktreeRecovery: recovery })}\n`);
    return;
  }
  if (request.operation === "prepare-tasks") {
    const { prepareTaskRows } = await import("./tasks/store");
    const { waitForStateLock } = await import("./state/lockWait");
    const result = await waitForStateLock("tasks.prepare.pipeline", () => prepareTaskRows(undefined, { warmReaders: false }))
      .then(() => ({ tasksPrepared: true }), error => ({ taskPreparationFailure: error instanceof Error ? error.message : String(error) }));
    process.stdout.write(`${JSON.stringify({ outcomes: [], ...result })}\n`);
    return;
  }
  if (request.operation === "waiting-form-refs") {
    const { withStateMutationActivation } = await import("./state/stateMutationBarrier");
    const { migrateWaitingFormRefsAtStartup } = await import("./tasks/waitingFormRefMigration");
    await withStateMutationActivation(() => migrateWaitingFormRefsAtStartup());
    process.stdout.write(`${JSON.stringify({ outcomes: [], waitingFormRefsFinished: true })}\n`);
    return;
  }
  const response = request.operation === "checkpoint" ? await (async () => {
    try {
      if (!request.fence) throw new Error("rollback checkpoint worker requires a hot-state fence");
      const { checkpointHotStateRollbackMirrorsForDemotion } = await import("./state/checkpointRollbackMirrors");
      const { withStateMutationActivation } = await import("./state/stateMutationBarrier");
      const { withStateFenceCheckpoint } = await import("./state/sqliteStateStore");
      const reportStep = process.env.LLV_CHECKPOINT_TIMING === "1"
        ? (step: string) => { process.stderr.write(`[checkpoint-step] ${step}\n`); }
        : undefined;
      const checkpoint = await withStateFenceCheckpoint(request.stateDirectory, request.fence,
        () => withStateMutationActivation(() => checkpointHotStateRollbackMirrorsForDemotion(reportStep)));
      reportStep?.("worker-exit");
      return { outcomes: [], checkpoint };
    } catch (error) {
      // The caller's record has to name the refusal; stderr only holds the trace.
      console.error(error);
      return { outcomes: [], checkpointFailure: error instanceof Error ? error.message : String(error) };
    }
  })() : await answerBackupWorkerRequest(request, (done, total) => {
    process.stdout.write(`${JSON.stringify({ activationProgress: [done, total] })}\n`);
  });
  process.stdout.write(`${JSON.stringify(response)}\n`);
});
