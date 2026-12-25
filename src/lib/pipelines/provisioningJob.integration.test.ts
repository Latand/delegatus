import { Database } from "bun:sqlite";
import { SqliteStateCollection, type StateBoundedTransaction } from "@/lib/state/sqliteStateStore";
import { realExec } from "@/lib/workflows/provision";
import { FlowPipelineController } from "./controller";
import { settlePipelineControllerJobs, startPipelineControllerJob } from "./controllerJobs";
import { tickPipelinesController } from "./controllerPass";
import { settlePipelineStopReadLanes } from "./controllerStopRead";
import { BUILD_ONLY, create, createPipelineFromRequest, expect, fs, harness, path, realWorktreeLane, spyOn, test } from "./engine.fixture";
import { latch, until, withControllerAuditState } from "./fixtures/ownedStageControl";
import { findControllerPipeline, loadPipelines, savePipelines, withPipelineMutation, withProvisioningCheckpoint } from "./store";
import { advanceProvisioningJob, settleProvisioningJobsForTests } from "./provisioningJob";
import { provisioningStripe, tryProvisioningLock } from "./provisionCheckoutCustody";
import { driveProvisioning, fixtureLaunchCount, incompleteInstallerCensusRetryAt, replaceFixtureFile, startFixtureController, waitForFixture } from "./fixtures/provisioningJob.fixture";
import { removeProvisioningFixture, seedProvisioningPackage } from "../../../scripts/verify-provisioning-release.mjs";
import type { Pipeline } from "./types";

test("concurrent provisions defer to a queued repository owner and all start their first stage", () => withControllerAuditState(async () => {
  const { h, repo, root, base } = await realWorktreeLane("provision-queue-budget", BUILD_ONLY as never);
  const commonDir = path.join(repo, ".git");
  const stripe = provisioningStripe(commonDir);
  const gates = Array.from({ length: 3 }, () => ({ reached: latch(), release: latch() }));
  let wall = Date.parse("2026-11-24T10:00:00Z");
  h.ports.now = () => new Date(wall).toISOString();
  h.ports.provisionClock = { wallMs: () => wall, monotonicMs: () => 0, arm: () => () => {} };
  const lock = await tryProvisioningLock(process.env.LLV_STATE_DIR!, "repo", stripe, false, new AbortController().signal, () => {});
  try {
    expect(lock).not.toBeNull();
    const lanes = await Promise.all(gates.map(async (_, i) => {
      const { pipeline, error } = await createPipelineFromRequest({ task: `Provision queued lane ${i + 1}`,
        repoDir: repo, baseRef: base, publication: "internal", stages: BUILD_ONLY as never }, h.ports);
      if (!pipeline) throw new Error(error);
      return pipeline;
    }));
    const byId = new Map(lanes.map((lane, i) => [lane.id, gates[i]!]));
    h.ports.observeProvisioningCheckpoint = async (id, step) => {
      const gate = byId.get(id);
      if (gate && step?.step === "resolvingRepository") {
        gate.reached.resolve();
        await gate.release.promise;
      }
    };
    const jobs = lanes.map(row => advanceProvisioningJob(row, h.ports, { parked: () => {} }));
    await until(Promise.all(gates.map(gate => gate.reached.promise)));
    const waiting = async (i: number) => {
      gates[i]!.release.resolve();
      await jobs[i];
      const row = await findControllerPipeline(lanes[i]!.id);
      expect(row?.stateDetail).toContain("waiting-for-provisioning-turn");
      expect(row?.runs[0]?.attempts).toHaveLength(0);
      expect(row?.provisioningJob).toMatchObject({ status: "waiting", step: "waitingForTurn", resource: `repo:${stripe}` });
      return row!.provisioningJob!;
    };
    const head = await waiting(0);
    const second = await waiting(1);
    expect(second.blockingOwnerToken).toBe(head.token);
    lock!.close();
    // Both resource locks are free, but the persisted repository queue still
    // belongs to the first lane. The last lane must defer to that same owner.
    const third = await waiting(2);
    expect(third.blockingOwnerToken).toBe(head.token);
    const countBefore = h.spawnInputs.length;
    for (const [i, slot] of [head, second, third].entries()) {
      wall = Math.max(wall, slot.retryAt!);
      const current = (await findControllerPipeline(lanes[i]!.id))!;
      expect(await advanceProvisioningJob(current, h.ports, { parked: () => {} })).toBe(true);
      expect((await findControllerPipeline(current.id))?.state).toBe("running");
    }
    await driveProvisioning(h.ports, async () => {
      const rows = await Promise.all(lanes.map(lane => findControllerPipeline(lane.id)));
      return rows.every(row => row?.runs[0]?.attempts[0]?.state === "running");
    });
    for (const lane of lanes) {
      const row = await findControllerPipeline(lane.id);
      expect(row?.provisioningJob).toBeUndefined();
      expect(row?.runs[0]?.attempts).toHaveLength(1);
      expect(h.spawnInputs.slice(countBefore).filter(input => input.cwd === lane.worktreeDir)).toHaveLength(1);
    }
  } finally {
    lock?.close();
    for (const gate of gates) gate.release.resolve();
    await settleProvisioningJobsForTests();
    await settlePipelineControllerJobs();
    await settlePipelineStopReadLanes();
    await removeProvisioningFixture(root);
  }
}));

test.each([[5, true], [9, false]] as const)("a %i-row provisioning checkpoint retries at most once (commits=%s)", (rows, commits) =>
  withControllerAuditState(async () => {
    const h = harness();
    const lane = await create(h.ports, BUILD_ONLY as never);
    let attempts = 0;
    const checkpoint = withProvisioningCheckpoint(tx => {
      attempts++;
      const current = tx.get(lane.id)!;
      expect(current.stateDetail).toBe(lane.stateDetail);
      tx.put({ ...current, stateDetail: "checkpoint saved" });
      for (let i = 3; i <= rows; i++) tx.get(`checkpoint-row-${i}`);
    }, 500);
    if (commits) await checkpoint;
    else await expect(checkpoint).rejects.toThrow('state patch row budget exceeded (limit 8, operation 9, pipelines.get "checkpoint-row-9")');
    expect(attempts).toBe(2);
    expect((await findControllerPipeline(lane.id))?.stateDetail).toBe(commits ? "checkpoint saved" : lane.stateDetail);
  }));

test.each([false, true])("a provisioning replay that expires at lease admission keeps its original refusal (busy=%s)", busy =>
  withControllerAuditState(async () => {
    const lane = await create(harness().ports, BUILD_ONLY as never);
    const db = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"), { readonly: true });
    const revision = () => db.query("SELECT revision FROM state_collections WHERE collection='pipelines'").get();
    const before = revision();
    const nativeExec = Database.prototype.exec;
    const nativePatch = SqliteStateCollection.prototype.boundedPatchAsync;
    let attempts = 0, now = 0, atRetryLease = false, reached = false;
    const clock = spyOn(performance, "now").mockImplementation(() => now);
    const patch = spyOn(SqliteStateCollection.prototype, "boundedPatchAsync").mockImplementation(function <R>(
      this: SqliteStateCollection<unknown>, limit: number, operation: (tx: StateBoundedTransaction<unknown>) => R, waitMs?: number,
    ) {
      if (limit === 8) atRetryLease = true;
      return (nativePatch<R>).call(this, limit, operation, waitMs);
    });
    const exec = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql, ...bindings) {
      if (atRetryLease && !reached && sql === "BEGIN IMMEDIATE") {
        reached = true;
        now = 501;
        if (busy) throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
      }
      return nativeExec.call(this, sql, ...bindings);
    });
    try {
      try {
        await expect(withProvisioningCheckpoint(tx => {
          attempts++;
          const current = tx.get(lane.id)!;
          tx.put({ ...current, stateDetail: "checkpoint saved" });
          for (let i = 3; i <= 5; i++) tx.get(`checkpoint-row-${i}`);
        }, 500)).rejects.toThrow('state patch row budget exceeded (limit 4, operation 5, pipelines.get "checkpoint-row-5")');
      } finally {
        exec.mockRestore();
        patch.mockRestore();
        clock.mockRestore();
      }
      expect(reached).toBe(true);
      expect(attempts).toBe(1);
      expect(revision()).toEqual(before);
      expect((await findControllerPipeline(lane.id))?.stateDetail).toBe(lane.stateDetail);
    } finally { db.close(); }
  }));

test("a provisioning replay reads a replacement fence committed after rollback by another process", () => withControllerAuditState(async () => {
  const { h, repo, root, base } = await realWorktreeLane("provision-replay-fence", BUILD_ONLY as never);
  try {
    await settleProvisioningJobsForTests();
    await settlePipelineControllerJobs();
    savePipelines([]);
    const lane = (await createPipelineFromRequest({ task: "Provision a fenced lane", repoDir: repo, baseRef: base,
      publication: "internal", stages: BUILD_ONLY as never }, h.ports)).pipeline!;
    const resource = `repo:${provisioningStripe(path.join(repo, ".git"))}`;
    const replacementToken = "peer-provisioning-fence";
    let wall = Date.parse("2026-11-24T10:00:00Z");
    h.ports.now = () => new Date(wall).toISOString();
    h.ports.provisionClock = { wallMs: () => wall, monotonicMs: () => 0, arm: () => () => {} };
    const spawnCount = h.spawnInputs.length;
    let before: Pipeline | null = null;
    let firstWrite: Pipeline | undefined;
    let replayToken: string | undefined;
    const reached = latch(), peerCommitted = latch();
    h.ports.observeProvisioningCheckpoint = async (id, step) => {
      if (id !== lane.id || step?.step !== "resolvingRepository") return;
      before = await findControllerPipeline(id);
      wall++;
    };
    const nativePatch = SqliteStateCollection.prototype.boundedPatchAsync;
    const patch = spyOn(SqliteStateCollection.prototype, "boundedPatchAsync").mockImplementation(async function <R>(
      this: SqliteStateCollection<unknown>, limit: number, operation: (tx: StateBoundedTransaction<unknown>) => R, waitMs?: number,
    ) {
      const run = nativePatch<R>;
      if (before && !firstWrite && limit === 4) {
        return run.call(this, limit, tx => {
          const result = operation({ ...tx, put: row => { firstWrite = row as Pipeline; tx.put(row); } });
          for (let i = 1; i <= 4; i++) tx.get(`replay-budget-row-${i}`);
          return result;
        }, waitMs);
      }
      if (firstWrite && limit === 8) {
        reached.resolve();
        await peerCommitted.promise;
        return run.call(this, limit, tx => operation({ ...tx, get: key => {
          const row = tx.get(key) as Pipeline | null;
          if (key === lane.id) replayToken = row?.provisioningJob?.token;
          return row;
        } }), waitMs);
      }
      return run.call(this, limit, operation, waitMs);
    });
    // Exclude the fixture barrier and process startup from the admission clock.
    const nativeNow = performance.now.bind(performance);
    let pausedAt: number | undefined, pausedMs = 0;
    const clock = spyOn(performance, "now").mockImplementation(() => (pausedAt ?? nativeNow()) - pausedMs);
    const job = advanceProvisioningJob(lane, h.ports, { parked: () => { throw new Error("superseded checkpoint parked"); } })!;
    try {
      await until(Promise.race([reached.promise, job.then(() => { throw new Error("checkpoint did not replay"); })]));
      pausedAt = nativeNow();
      const { executionDeadlineAt: originalDeadline, token: originalToken } = before!.provisioningJob!;
      expect(firstWrite?.provisioningJob?.executionDeadlineAt).toBe(originalDeadline + 1);
      const peer = await realExec(process.execPath, ["--eval", `
        const { withDeliveryMutation } = await import(${JSON.stringify(path.join(import.meta.dir, "store.ts"))});
        withDeliveryMutation(tx => {
          const [id, token, resource, deadline, originalToken] = ${JSON.stringify([lane.id, replacementToken, resource, originalDeadline, originalToken])};
          const row = tx.get(id);
          if (row.provisioningJob.executionDeadlineAt !== deadline || row.provisioningJob.token !== originalToken
            || tx.provisioningWaitHead(resource) !== undefined || row.runs[0].attempts.length !== 0) {
            throw new Error("peer did not observe the rolled-back checkpoint");
          }
          row.provisioningJob = { ...row.provisioningJob, token, resource, status: "waiting", step: "waitingForTurn",
            waitReason: "waiting-for-provisioning-turn", retryAt: deadline };
          row.stateDetail = "checkpoint saved by peer";
          tx.put(row);
        });
      `], process.cwd(), process.env, { timeoutMs: 5_000 });
      expect(peer.code, peer.stderr).toBe(0);
    } finally {
      if (pausedAt !== undefined) {
        pausedMs += nativeNow() - pausedAt;
        pausedAt = undefined;
      }
      peerCommitted.resolve();
      try { await job; }
      finally { patch.mockRestore(); clock.mockRestore(); }
    }
    expect(replayToken).toBe(replacementToken);
    const saved = await findControllerPipeline(lane.id);
    expect(saved).toMatchObject({ state: "provisioning", stateDetail: "checkpoint saved by peer",
      provisioningJob: { token: replacementToken, step: "waitingForTurn", resource } });
    expect(loadPipelines().map(row => row.id)).toEqual([lane.id]);
    const db = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"), { readonly: true });
    try { expect(db.query("SELECT row_key, resource FROM pipeline_provision_wait").all()).toEqual([{ row_key: lane.id, resource }]); }
    finally { db.close(); }
    expect(saved?.runs[0]?.attempts).toEqual([]);
    expect(h.spawnInputs).toHaveLength(spawnCount);
  } finally {
    await settleProvisioningJobsForTests();
    await settlePipelineControllerJobs();
    await settlePipelineStopReadLanes();
    await removeProvisioningFixture(root);
  }
}));

test.each(["before dispatch", "after dispatch"] as const)("superseding a provisioning lane around fetch preserves only the admitted-first ordering (%s)", async order => withControllerAuditState(async () => {
  const fixture = await realWorktreeLane(`provision-fetch-${order.replaceAll(" ", "-")}`, BUILD_ONLY as never);
  const { h, repo, root } = fixture;
  const reached = latch(), release = latch();
  let fetches = 0, adds = 0;
  try {
    delete h.ports.provisionExec;
    const execute = h.ports.exec;
    h.ports.exec = async (command, args, cwd, env, options) => {
      if (command === "git" && args[0] === "fetch") {
        fetches++;
        if (order === "after dispatch") { reached.resolve(); await release.promise; }
      }
      if (command === "git" && args[0] === "worktree" && args[1] === "add") adds++;
      return execute(command, args, cwd, env, options);
    };
    h.ports.beforeGitDispatch = async (command, args) => {
      if (order === "before dispatch" && command === "git" && args[0] === "fetch") {
        reached.resolve();
        await release.promise;
      }
    };
    const lane = (await createPipelineFromRequest({ task: "Fence a superseded provisioning fetch", repoDir: repo,
      publication: "internal", stages: BUILD_ONLY as never }, h.ports)).pipeline!;
    const run = driveProvisioning(h.ports, async () => (await findControllerPipeline(lane.id))?.state === "closed");
    await until(reached.promise);
    await withPipelineMutation(async (rows, persist) => {
      const current = rows.find(row => row.id === lane.id)!;
      current.state = "closed";
      current.closedAt = h.ports.now();
      current.cursor = null;
      current.controlGeneration = "superseded-fetch-control";
      await persist([current]);
    });
    release.resolve();
    await run;
    await settleProvisioningJobsForTests();
    expect(fetches).toBe(order === "after dispatch" ? 1 : 0);
    expect(adds).toBe(0);
    expect((await findControllerPipeline(lane.id))?.runs[0]?.attempts).toHaveLength(0);
  } finally {
    release.resolve();
    await settleProvisioningJobsForTests();
    await settlePipelineControllerJobs();
    await settlePipelineStopReadLanes();
    await removeProvisioningFixture(root);
  }
}));

test("a repository alias swap at Git dispatch refuses before touching the replacement checkout", () => withControllerAuditState(async () => {
  const fixture = await realWorktreeLane("provision-alias-dispatch", BUILD_ONLY as never);
  const { h, repo, origin, root, base, git } = fixture;
  const alias = path.join(root, "repo-alias"), oldAlias = path.join(root, "repo-alias-old"), replacement = path.join(root, "replacement.git");
  await settleProvisioningJobsForTests();
  savePipelines([]);
  delete h.ports.provisionExec;
  fs.symlinkSync(repo, alias);
  await git(root, "clone", "--bare", origin, replacement);
  const beforeReplacementRefs = await git(replacement, "show-ref");
  let swapped = false;
  h.ports.beforeGitDispatch = async (command, args) => {
    if (swapped || command !== "git" || args[0] !== "worktree" || args[1] !== "add") return;
    swapped = true;
    fs.renameSync(alias, oldAlias);
    fs.symlinkSync(replacement, alias);
  };
  const created = await createPipelineFromRequest({ task: "Refuse a changed repository alias before add",
    repoDir: alias, baseRef: base, publication: "internal", stages: BUILD_ONLY as never }, h.ports);
  const lane = created.pipeline!;
  await withPipelineMutation(async (rows, persist) => {
    const current = rows.find(row => row.id === lane.id)!;
    current.repoDir = alias;
    await persist([current]);
  });
  try {
    await driveProvisioning(h.ports, async () => {
      const state = (await findControllerPipeline(lane.id))?.state;
      return state === "needs_decision" || state === "running";
    });
    const parked = (await findControllerPipeline(lane.id))!;
    expect(swapped).toBe(true);
    expect(parked.stateDetail).toContain("repository or checkout identity changed before Git dispatch");
    expect(fs.existsSync(lane.worktreeDir)).toBe(false);
    expect(await git(replacement, "show-ref")).toBe(beforeReplacementRefs);
    expect(await git(repo, "show-ref", "--verify", `refs/heads/${lane.branch}`).catch(() => "missing")).toBe("missing");
    expect(parked.runs[0]?.attempts).toHaveLength(0);
  } finally {
    await settleProvisioningJobsForTests();
    await settlePipelineControllerJobs();
    await settlePipelineStopReadLanes();
    await removeProvisioningFixture(root);
  }
}));

test("a withdrawn release fence resumes provisioning only after writer authority returns", () => withControllerAuditState(async () => {
  const fixture = await realWorktreeLane("provision-fence-withdrawal", BUILD_ONLY as never);
  const { h, repo, root } = fixture;
  const jobs = await import("./provisioningJob");
  try {
    await settleProvisioningJobsForTests();
    savePipelines([]);
    await jobs.stopProvisioningJobsForDemotion();
    const lane = (await createPipelineFromRequest({ task: "Resume provisioning after a withdrawn fence",
      repoDir: repo, baseRef: fixture.base, publication: "internal", stages: BUILD_ONLY as never }, h.ports)).pipeline!;
    expect(jobs.advanceProvisioningJob(lane, h.ports, { parked() {} })).toBeUndefined();
    expect(jobs.resumeProvisioningJobsAfterFenceWithdrawal(() => false)).toBe(false);
    expect(jobs.advanceProvisioningJob(lane, h.ports, { parked() {} })).toBeUndefined();
    expect(jobs.resumeProvisioningJobsAfterFenceWithdrawal(() => true)).toBe(true);
    delete h.ports.provisionExec;
    let adds = 0;
    h.ports.beforeGitDispatch = async (command, args) => {
      if (command === "git" && args[0] === "worktree" && args[1] === "add") adds++;
    };
    await driveProvisioning(h.ports, async () => {
      const current = await findControllerPipeline(lane.id);
      return current?.state === "running" && current.provisioningJob === undefined;
    });
    expect(adds).toBe(1);
    expect((await findControllerPipeline(lane.id))?.lastPassedCommit).toBe(lane.baseRef);
  } finally {
    jobs.resumeProvisioningJobsAfterFenceWithdrawal(() => true);
    await settleProvisioningJobsForTests();
    await settlePipelineControllerJobs();
    await settlePipelineStopReadLanes();
    await removeProvisioningFixture(root);
  }
}));

test.skipIf(process.platform !== "linux")("legacy installer census follows checkout identity through a path alias", () => withControllerAuditState(async () => {
  const { observeLegacyInstaller } = await import("./provisionLegacyInstaller");
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR!, "legacy-cwd-alias-"));
  const checkout = path.join(root, "checkout"), alias = path.join(root, "checkout-alias");
  fs.mkdirSync(checkout);
  fs.symlinkSync(checkout, alias);
  const child = Bun.spawn([process.execPath, "-e", "process.stdin.resume()", "install"], {
    cwd: alias, stdin: "pipe", stdout: "ignore", stderr: "ignore",
  });
  try {
    const stop = performance.now() + 2_000;
    while (performance.now() < stop) {
      const observation = await observeLegacyInstaller(checkout);
      if (observation.kind === "possible-writer") {
        expect(observation.pid).toBe(child.pid);
        return;
      }
      await Bun.sleep(20);
    }
    throw new Error("legacy installer census did not identify the aliased checkout writer");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await child.exited;
    fs.rmSync(root, { recursive: true, force: true });
  }
}));

test.each(["disk", "repository turn", "executor pool"] as const)("a transient retry survives a long %s hold", blocker =>
  withControllerAuditState(async () => {
    const { advanceProvisioningJob, settleProvisioningJobsForTests } = await import("./provisioningJob");
    const { provisioningStripe, tryProvisioningLock } = await import("./provisionCheckoutCustody");
    const { h, repo, root, git } = await realWorktreeLane("transient-retry-hold", BUILD_ONLY as never);
    let wall = Date.parse("2026-11-25T08:00:00Z");
    h.ports.now = () => new Date(wall).toISOString();
    const lane = (await createPipelineFromRequest({ task: "Retry a transient checkout failure",
      repoDir: repo, publication: "internal", stages: BUILD_ONLY as never }, h.ports)).pipeline!;
    const run = async () => advanceProvisioningJob((await findControllerPipeline(lane.id))!, h.ports, { parked() {} });
    const exec = h.ports.provisionExec!;
    let adds = 0, diskHeld = false;
    h.ports.provisionExec = async (command, args, cwd, signal, options) => {
      if (command === "git" && args[0] === "worktree" && args[1] === "add" && args.includes(lane.worktreeDir) && ++adds <= 2) {
        throw new Error("connection reset by peer");
      }
      return exec(command, args, cwd, signal, options);
    };
    h.ports.worktreeDiskWait = () => diskHeld ? "waiting for disk space: fixture hold" : null;
    const release = latch(), full = latch();
    const peers: Promise<boolean>[] = [];
    let turn: Awaited<ReturnType<typeof tryProvisioningLock>> = null;
    try {
      await run();
      const first = (await findControllerPipeline(lane.id))!.provisioningJob!;
      expect(first.admittedAdd?.previousWait?.rounds).toBe(1);
      wall = first.retryAt!;
      if (blocker === "repository turn") {
        const common = await git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir");
        turn = await tryProvisioningLock(process.env.LLV_STATE_DIR!, "repo", provisioningStripe(common), false,
          new AbortController().signal, () => {});
        expect(turn).toBeTruthy();
      } else if (blocker === "disk") diskHeld = true;
      else {
        let entered = 0;
        const peerPorts = { ...h.ports, provisionExec: async () => {
          if (++entered === 4) full.resolve();
          await release.promise;
          return { code: 1, stdout: "", stderr: "fixture finished" };
        } };
        for (let index = 0; index < 4; index++) {
          const peer = (await createPipelineFromRequest({ task: `Occupy provisioning executor ${index}`,
            repoDir: repo, publication: "internal", stages: BUILD_ONLY as never }, h.ports)).pipeline!;
          peers.push(advanceProvisioningJob(peer, peerPorts, { parked() {} })!);
        }
        await until(full.promise);
      }
      await run();
      expect(adds).toBe(1);
      wall += blocker === "repository turn" ? 400_000 : 181_000;
      await run();
      expect(adds).toBe(1);
      const waiting = (await findControllerPipeline(lane.id))!.provisioningJob!;
      if (blocker === "repository turn") {
        expect(waiting.status).toBe("waiting");
        expect((await findControllerPipeline(lane.id))?.state).toBe("provisioning");
      }
      turn?.close();
      diskHeld = false;
      release.resolve();
      await Promise.all(peers);
      wall = Math.max(wall, waiting.retryAt!);
      await run();
      const retried = (await findControllerPipeline(lane.id))!;
      expect(retried.stateDetail).toBe("provisioning deferred: the network connection failed");
      expect(retried.provisioningJob!.admittedAdd?.previousWait?.rounds).toBe(2);
      expect(retried.provisioningJob!.retryAt! - wall).toBe(10_000);
      wall = retried.provisioningJob!.retryAt!;
      await driveProvisioning(h.ports, async () => (await findControllerPipeline(lane.id))?.runs[0]?.attempts[0]?.state === "running");
      expect(adds).toBe(3);
      expect((await findControllerPipeline(lane.id))?.runs[0]?.attempts).toHaveLength(1);
    } finally {
      turn?.close();
      release.resolve();
      await Promise.all(peers);
      await settleProvisioningJobsForTests();
      await settlePipelineControllerJobs();
      await settlePipelineStopReadLanes();
      await removeProvisioningFixture(root);
    }
  }), 20_000);

test("a transient retry keeps its charged backoff across process restart during disk pressure", () => withControllerAuditState(async () => {
  const { h, repo, root } = await realWorktreeLane("retry-disk-restart", BUILD_ONLY as never);
  const lane = (await createPipelineFromRequest({ task: "Keep the retry budget through a restart during disk pressure",
    repoDir: repo, publication: "internal", stages: BUILD_ONLY as never }, h.ports)).pipeline!;
  const wallFile = path.join(root, "wall-time");
  const marker = path.join(root, "disk-hold");
  const failures = path.join(root, "transient-faults");
  const launches = path.join(root, "first-children");
  const end = path.join(root, "controller-end");
  const input = { lane: lane.id, launches, end, wallFile };
  const faults = { diskHold: { marker }, transientAdd: { checkout: lane.worktreeDir, failures } };
  const controllers: ReturnType<typeof startFixtureController>[] = [];
  const start = (inject: boolean) => {
    const controller = startFixtureController({ ...input, ...(inject ? faults : {}) });
    controllers.push(controller);
    return controller;
  };
  const setWall = (ms: number) => replaceFixtureFile(wallFile, new Date(ms).toISOString());
  const read = () => findControllerPipeline(lane.id);
  try {
    setWall(Date.now());
    const first = start(true);
    await waitForFixture(async () => (await read())?.provisioningJob?.status === "waiting", "first transient retry");
    const failure = (await read())!.provisioningJob!;
    fs.writeFileSync(marker, "");
    setWall(failure.retryAt!);
    await waitForFixture(async () => (await read())?.stateDetail?.includes("waiting for disk space") === true, "recorded disk hold");
    await first.stop("SIGKILL");
    setWall(failure.retryAt! + 181_000);
    const second = start(true);
    await waitForFixture(async () => {
      const slot = (await read())?.provisioningJob;
      return slot?.status === "waiting" && slot.retryAt! > failure.retryAt! + 181_000;
    }, "second controller sees the disk hold");
    const waiting = (await read())!.provisioningJob!;
    expect(fs.readFileSync(failures, "utf8")).toBe("fault\n");
    fs.unlinkSync(marker);
    setWall(waiting.retryAt!);
    await waitForFixture(async () => {
      const current = await read();
      return current?.state === "needs_decision" || current?.provisioningJob?.admittedAdd?.previousWait?.rounds === 2;
    }, "second transient result");
    const retried = (await read())!;
    expect(retried.stateDetail).toBe("provisioning deferred: the network connection failed");
    const retry = retried.provisioningJob!.admittedAdd!.previousWait!;
    expect(Date.parse(retry.startedAt)).toBe(waiting.retryAt! - 5_000);
    expect(Date.parse(retry.retryAfter)).toBe(waiting.retryAt! + 10_000);
    await second.stop("SIGKILL");
    setWall(Date.parse(retry.retryAfter));
    const third = start(false);
    expect(await third.child.exited, await third.output).toBe(0);
    expect(fs.readFileSync(failures, "utf8")).toBe("fault\nfault\n");
    expect(fixtureLaunchCount(launches, lane.worktreeDir)).toBe(1);
    expect((await read())?.runs[0]?.attempts).toHaveLength(1);
  } finally {
    fs.writeFileSync(end, "");
    for (const controller of controllers) await controller.stop();
    await removeProvisioningFixture(root);
  }
}), 32_000);

test("a held dependency reply expires and the controller adopts the original checkout", () => withControllerAuditState(async () => {
  const fixture = await realWorktreeLane("held-dependency-reply", BUILD_ONLY as never);
  const { h, repo, git, root } = fixture;
  const remoteExec = h.ports.provisionExec!;
  const held = latch(), release = latch();
  const timers = new Map<number, { at: number; callback: () => void }>();
  let nextTimer = 0, monotonic = 0, wall = Date.parse("2026-11-24T10:00:00Z");
  Object.assign(h.ports, {
    now: () => new Date(wall).toISOString(),
    provisionClock: {
      wallMs: () => wall,
      monotonicMs: () => monotonic,
      arm(delay: number, callback: () => void) {
        const key = nextTimer++;
        timers.set(key, { at: monotonic + delay, callback });
        return () => { timers.delete(key); };
      },
    },
  });
  const advance = (by: number) => {
    wall += by;
    monotonic += by;
    for (const [key, timer] of timers) if (timer.at <= monotonic) {
      timers.delete(key);
      timer.callback();
    }
  };
  let adds = 0, checks = 0, launches = 0;
  let checkout = "";
  let laneId = "";
  let cancelled: AbortSignal | undefined;
  const controller = new FlowPipelineController({
    tickPipelines: entries => tickPipelinesController(entries, h.ports),
    scan: async () => ({ files: [], complete: false }),
    scheduleTimeout: (callback, delay) => setTimeout(callback, delay),
    clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
    log: () => {},
  }, { phaseDeadlineMs: 15_000, maxPasses: 1 });
  const tickUntil = async (predicate: () => Promise<boolean>) => {
    const stop = performance.now() + 4_000;
    while (!await predicate()) {
      if (performance.now() >= stop) {
        const row = await findControllerPipeline(laneId);
        throw new Error(`controller fixture did not converge: ${row?.state} ${row?.stateDetail} ${row?.provisioningJob?.step}`);
      }
      await controller.tick();
      await Bun.sleep(15);
    }
  };
  try {
    fs.appendFileSync(path.join(repo, ".gitignore"), "node_modules\n");
    fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "delegatus-cli" }));
    fs.writeFileSync(path.join(repo, "bun.lock"), JSON.stringify({
      lockfileVersion: 1, configVersion: 1, workspaces: { "": { name: "delegatus-cli" } }, packages: {},
    }));
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "fixture dependency inputs");
    await git(repo, "push", "origin", "main");
    const planned = await git(repo, "rev-parse", "HEAD");
    const spawn = h.ports.spawnAgent;
    h.ports.spawnAgent = async (input, reserve) => {
      const result = await spawn(input, reserve);
      if (input.cwd === checkout) {
        launches++;
        const child = Bun.spawn([process.execPath, "-e", "process.exit(0)"], { cwd: checkout, stdio: ["ignore", "ignore", "ignore"] });
        try { expect(await child.exited).toBe(0); }
        finally { if (child.exitCode === null) { child.kill(); await child.exited; } }
      }
      return result;
    };
    h.ports.provisionExec = async (command, args, cwd, signal, options) => {
      // A sealed empty graph is enough to exercise adoption after the fault.
      // Bun itself deletes empty lockfiles; the real install runs below.
      if (command === "bun" && args[0] === "install") return { code: 0, stdout: "", stderr: "" };
      if (command === "git" && args[0] === "worktree" && args[1] === "add") adds++;
      const result = await remoteExec(command, args, cwd, signal, options);
      if (cwd === checkout && command === "git" && args[0] === "check-ignore" && args.at(-1) === "node_modules" && ++checks === 1) {
        expect(result.code).toBe(0);
        cancelled = signal;
        held.resolve();
        await release.promise;
      }
      return result;
    };
    const created = await createPipelineFromRequest({ task: "Recover a held dependency reply", publication: "internal",
      repoDir: repo, stages: BUILD_ONLY as never }, h.ports);
    const lane = created.pipeline!;
    laneId = lane.id;
    checkout = lane.worktreeDir;
    await controller.tick();
    await until(held.promise);
    expect(await git(checkout, "rev-parse", "HEAD")).toBe(planned);
    const before = await findControllerPipeline(lane.id);
    expect(before?.runs[0]?.attempts).toHaveLength(0);
    expect(before).toMatchObject({ provisioningJob: { step: "checkingDependencies", status: "running" } });
    const window = before!.provisioningJob!.deadlineAt - wall;
    advance(window - 1);
    const ordinary = wall;
    for (const jump of [120_000, -120_000]) {
      wall = ordinary + jump;
      await controller.tick();
      expect((await findControllerPipeline(lane.id))?.provisioningJob?.token).toBe(before!.provisioningJob!.token);
      expect(cancelled?.aborted).toBe(false);
    }
    wall = ordinary;
    expect(cancelled?.aborted).toBe(false);
    advance(1);
    await tickUntil(async () => (await findControllerPipeline(lane.id))?.provisioningJob?.status === "waiting");
    expect(cancelled?.aborted).toBe(true);
    const after = await findControllerPipeline(lane.id);
    expect(after).toMatchObject({ provisioningJob: { interruption: { step: "checkingDependencies", reason: "provision-step-timeout" } } });
    await git(repo, "commit", "--allow-empty", "-m", "advance the followed base");
    await git(repo, "push", "origin", "main");
    advance(after!.provisioningJob!.retryAt! - wall);
    await tickUntil(async () => launches === 1);
    release.resolve();
    await controller.tick();
    expect(await git(checkout, "rev-parse", "HEAD")).toBe(planned);
    expect(adds).toBe(1);
    expect(launches).toBe(1);
    expect((await findControllerPipeline(lane.id))?.runs[0]?.attempts).toHaveLength(1);
  } finally {
    release.resolve();
    // The base comparator has only the legacy controller pool.
    const job = await import("./provisioningJob").catch(() => null);
    await job?.settleProvisioningJobsForTests();
    await settlePipelineControllerJobs();
    await settlePipelineStopReadLanes();
    await removeProvisioningFixture(root);
  }
}), 20_000);

test("the checkout release starts a leased worker and consumes a cold shared graph", () => withControllerAuditState(async () => {
  const fixture = await realWorktreeLane("cold-toolchain-worker", BUILD_ONLY as never);
  const { h, git, repo, root } = fixture;
  let closeSupply: (() => Promise<void>) | undefined;
  try {
    closeSupply = await seedProvisioningPackage(repo, root, process.env, process.execPath);
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "fixture dependency inputs");
    await git(repo, "push", "origin", "main");
    const planned = await git(repo, "rev-parse", "HEAD");
    delete h.ports.provisionExec;
    h.ports.now = () => new Date().toISOString();
    const created = await createPipelineFromRequest({ task: "Prepare a cold shared graph", publication: "internal", repoDir: repo,
      stages: BUILD_ONLY as never }, h.ports);
    const lane = created.pipeline!;
    const stop = performance.now() + 12_000;
    let current = await findControllerPipeline(lane.id);
    while (current?.state === "provisioning" && performance.now() < stop) {
      await tickPipelinesController([], h.ports);
      await Bun.sleep(20);
      current = await findControllerPipeline(lane.id);
    }
    expect(current?.stateDetail, current?.provisioningJob?.step).toBeNull();
    expect(current).toMatchObject({ state: "running", lastPassedCommit: planned });
    expect(current?.provisioningJob).toBeUndefined();
    const linked = fs.realpathSync(path.join(lane.worktreeDir, "node_modules"));
    const receipt = JSON.parse(fs.readFileSync(path.join(linked, "..", "installed.json"), "utf8"));
    expect(receipt.key).toBe(path.basename(path.dirname(linked)));
    expect(await git(lane.worktreeDir, "rev-parse", "HEAD")).toBe(planned);
  } finally {
    await (await import("./provisioningJob")).settleProvisioningJobsForTests();
    await closeSupply?.();
    await settlePipelineControllerJobs();
    await settlePipelineStopReadLanes();
    await removeProvisioningFixture(root);
  }
}), 18_000);

test("a held payload scan expires under the sealed-graph step and adopts without another add", () =>
  withControllerAuditState(async () => {
    const { h, git, repo, root } = await realWorktreeLane("held-sealed-graph-scan", BUILD_ONLY as never);
    const { prepareLockedDependencies } = await import("./lockedDependencies");
    const { recordWorktreeProvenance } = await import("./worktreeProvenance");
    const { settleProvisioningJobsForTests } = await import("./provisioningJob");
    const diagnostics = spyOn(await import("./controllerJobs"), "reportProvisioningPhase");
    const release = latch();
    let supply: (() => Promise<void>) | undefined;
    let wall = Date.now(), monotonic = 0, scans = 0, children = 0;
    const timers = new Set<{ at: number; run: () => void }>();
    const advance = (by: number) => {
      wall += by;
      monotonic += by;
      for (const timer of [...timers]) if (timer.at <= monotonic) {
        timers.delete(timer);
        timer.run();
      }
    };
    try {
      supply = await seedProvisioningPackage(repo, root, process.env, process.execPath);
      await git(repo, "add", ".");
      await git(repo, "commit", "-m", "fixture inputs for the sealed graph");
      await git(repo, "push", "origin", "main");
      const sha = await git(repo, "rev-parse", "HEAD");
      delete h.ports.provisionExec;
      h.ports.now = () => new Date(wall).toISOString();
      h.ports.provisionClock = {
        wallMs: () => wall, monotonicMs: () => monotonic,
        arm(delay, run) {
          const timer = { at: monotonic + delay, run };
          timers.add(timer);
          return () => { timers.delete(timer); };
        },
      };
      const lane = (await createPipelineFromRequest({ task: "Recover the sealed graph after a lost scan",
        repoDir: repo, baseRef: sha, publication: "internal", stages: BUILD_ONLY as never }, h.ports)).pipeline!;
      await git(repo, "worktree", "add", "-b", lane.branch, lane.worktreeDir, sha);
      expect(recordWorktreeProvenance(lane.worktreeDir, { creator: "pipeline", id: lane.id })).toBe(true);
      expect(await prepareLockedDependencies(lane.worktreeDir, { repository: repo })).toBe(true);
      const graph = fs.realpathSync(path.join(lane.worktreeDir, "node_modules"));
      const spawn = h.ports.spawnAgent;
      h.ports.spawnAgent = async (input, reserve) => {
        const result = await spawn(input, reserve);
        if (input.cwd === lane.worktreeDir) {
          const child = Bun.spawn([process.execPath, "-e", "process.exit(0)"], {
            cwd: input.cwd, stdout: "ignore", stderr: "ignore", timeout: 3_000,
          });
          expect(await child.exited).toBe(0);
          children++;
        }
        return result;
      };
      h.ports.provisionToolchainReply = async (id, type) => {
        if (id === lane.id && type === "payloadScanComplete" && ++scans === 1) await release.promise;
      };
      await driveProvisioning(h.ports, async () => scans === 1);
      const before = (await findControllerPipeline(lane.id))!;
      expect(before.provisioningJob).toMatchObject({ step: "validatingSealedGraph", status: "running" });
      expect(before.runs[0]?.attempts).toHaveLength(0);
      advance(before.provisioningJob!.deadlineAt - wall - 1);
      await tickPipelinesController([], h.ports);
      expect((await findControllerPipeline(lane.id))?.provisioningJob?.token).toBe(before.provisioningJob?.token);
      advance(1);
      await driveProvisioning(h.ports, async () => (await findControllerPipeline(lane.id))?.provisioningJob?.status === "waiting");
      const waiting = (await findControllerPipeline(lane.id))!.provisioningJob!;
      expect(waiting.interruption).toMatchObject({ step: "validatingSealedGraph", reason: "provision-step-timeout" });
      advance(waiting.retryAt! - wall);
      await driveProvisioning(h.ports, async () => (await findControllerPipeline(lane.id))?.runs[0]?.attempts[0]?.state === "running");
      release.resolve();
      expect((await findControllerPipeline(lane.id))?.runs[0]?.attempts).toHaveLength(1);
      expect(children).toBe(1);
      expect(fs.realpathSync(path.join(lane.worktreeDir, "node_modules"))).toBe(graph);
      expect(diagnostics.mock.calls.filter(([id, event]) =>
        id === lane.id && event.phase === "git-started" && event.step === "worktree-add")).toHaveLength(0);
    } finally {
      diagnostics.mockRestore();
      release.resolve();
      await settleProvisioningJobsForTests();
      await supply?.();
      await settlePipelineControllerJobs();
      await settlePipelineStopReadLanes();
      await removeProvisioningFixture(root);
    }
  }), 24_000);

test.each([["recovers", 4, 35_000], ["parks after its bounded retries", 2, Infinity]] as const)(
  "a sealed graph scan that several new lanes slow down %s", (outcome, count, scanMs) => withControllerAuditState(async () => {
    const { h, git, repo, root } = await realWorktreeLane("concurrent-sealed-graph-scans", BUILD_ONLY as never);
    const { prepareLockedDependencies } = await import("./lockedDependencies");
    const { recordWorktreeProvenance } = await import("./worktreeProvenance");
    let supply: (() => Promise<void>) | undefined;
    const origin = Date.parse("2026-12-15T10:00:00Z");
    let monotonic = 0;
    const wall = () => origin + monotonic;
    const timers = new Set<{ at: number; run: () => void }>();
    const scans = new Map<string, { at: number; token: string; done: () => void }>();
    const attempts = new Map<string, number>();
    try {
      supply = await seedProvisioningPackage(repo, root, process.env, process.execPath);
      await git(repo, "add", ".");
      await git(repo, "commit", "-m", "fixture inputs for concurrent sealed graph scans");
      await git(repo, "push", "origin", "main");
      const sha = await git(repo, "rev-parse", "HEAD");
      delete h.ports.provisionExec;
      h.ports.now = () => new Date(wall()).toISOString();
      h.ports.provisionClock = {
        wallMs: wall, monotonicMs: () => monotonic,
        arm(delay, run) {
          const timer = { at: monotonic + delay, run };
          timers.add(timer);
          return () => { timers.delete(timer); };
        },
      };
      const lanes: Pipeline[] = [];
      for (let i = 0; i < count; i++) {
        const lane = (await createPipelineFromRequest({ task: `Validate the shared graph beside other lanes ${i + 1}`,
          repoDir: repo, baseRef: sha, publication: "internal", stages: BUILD_ONLY as never }, h.ports)).pipeline!;
        await git(repo, "worktree", "add", "-b", lane.branch, lane.worktreeDir, sha);
        expect(recordWorktreeProvenance(lane.worktreeDir, { creator: "pipeline", id: lane.id })).toBe(true);
        expect(await prepareLockedDependencies(lane.worktreeDir, { repository: repo })).toBe(true);
        lanes.push(lane);
      }
      h.ports.provisionToolchainReply = async (id, type) => {
        if (type !== "payloadScanComplete") return;
        const { token } = (await findControllerPipeline(id))!.provisioningJob!;
        attempts.set(id, (attempts.get(id) ?? 0) + 1);
        await new Promise<void>(resolve => scans.set(id, { at: monotonic + scanMs, token, done: resolve }));
      };
      // Real child work runs with the clock held. Time moves to the next event
      // only when every unfinished lane is waiting for it.
      const events = async (): Promise<number[] | null> => {
        const due: number[] = [];
        for (const { id } of lanes) {
          const row = (await findControllerPipeline(id))!;
          if (row.state !== "provisioning") continue;
          const slot = row.provisioningJob, scan = scans.get(id);
          if (slot?.status === "waiting" && slot.retryAt! > wall()) due.push(slot.retryAt! - origin);
          else if (slot?.status === "running" && scan?.token === slot.token) due.push(Math.min(scan.at, slot.deadlineAt - origin));
          else return null;
        }
        return due;
      };
      await driveProvisioning(h.ports, async () => {
        const due = await events();
        if (!due) return false;
        if (!due.length) return true;
        monotonic = Math.max(monotonic, Math.min(...due));
        for (const [id, scan] of scans) if (scan.at <= monotonic) { scans.delete(id); scan.done(); }
        for (const timer of [...timers]) if (timer.at <= monotonic) { timers.delete(timer); timer.run(); }
        return false;
      }, 50_000);
      for (const { id } of lanes) {
        const row = (await findControllerPipeline(id))!;
        expect(attempts.get(id)).toBeGreaterThan(1);
        if (outcome === "recovers") {
          expect(row.stateDetail).toBeNull();
          expect(row.state).toBe("running");
          expect(row.lastProvisioningInterruption).toMatchObject({ step: "validatingSealedGraph", reason: "provision-step-timeout" });
        } else {
          expect(row.state).toBe("needs_decision");
          expect(row.stateDetail).toContain("inspect the last provisioning step and retry-stage");
          expect(attempts.get(id)).toBeLessThanOrEqual(6);
        }
      }
    } finally {
      for (const scan of scans.values()) scan.done();
      await settleProvisioningJobsForTests();
      await supply?.();
      await settlePipelineControllerJobs();
      await settlePipelineStopReadLanes();
      await removeProvisioningFixture(root);
    }
  }), 60_000);

test("the leased worker borrows matching source tools without an install lockfile", () => withControllerAuditState(async () => {
  const { h, git, repo, root } = await realWorktreeLane("matching-private-source", BUILD_ONLY as never);
  try {
    fs.appendFileSync(path.join(repo, ".gitignore"), "node_modules\n");
    fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "fixture-tools" }));
    const source = path.join(repo, "node_modules");
    fs.mkdirSync(path.join(source, "fixture"), { recursive: true });
    fs.mkdirSync(path.join(source, ".bin"));
    fs.writeFileSync(path.join(source, "fixture", "cli.js"), "fixture executable\n", { mode: 0o755 });
    fs.symlinkSync("../fixture/cli.js", path.join(source, ".bin", "fixture"));
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "fixture matching source dependency inputs");
    await git(repo, "push", "origin", "main");
    delete h.ports.provisionExec;
    let wallOffset = 0;
    h.ports.now = () => new Date(Date.now() + wallOffset).toISOString();
    const { pipeline: lane } = await createPipelineFromRequest({ task: "Borrow matching source tools", publication: "internal",
      repoDir: repo, stages: BUILD_ONLY as never }, h.ports);
    await driveProvisioning(h.ports, async () => {
      const current = await findControllerPipeline(lane!.id);
      const retryAt = incompleteInstallerCensusRetryAt(current?.provisioningJob);
      if (retryAt !== undefined) wallOffset = Math.max(wallOffset, retryAt - Date.now());
      return current?.state !== "provisioning";
    }, 18_000);
    const current = await findControllerPipeline(lane!.id);
    expect(current?.stateDetail, current?.provisioningJob?.step).toBeNull();
    expect(current?.state).toBe("running");
    const local = path.join(lane!.worktreeDir, "node_modules");
    expect(fs.lstatSync(local).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(local, ".bin", "fixture"), "utf8")).toBe("fixture executable\n");
    fs.writeFileSync(path.join(local, "fixture", "cli.js"), "lane tools\n");
    expect(fs.readFileSync(path.join(source, "fixture", "cli.js"), "utf8")).toBe("fixture executable\n");
  } finally {
    await (await import("./provisioningJob")).settleProvisioningJobsForTests();
    await settlePipelineControllerJobs();
    await settlePipelineStopReadLanes();
    await removeProvisioningFixture(root);
  }
}), 24_000);

test("legacy exclusion leaves an expired v1 slot selectable without admitting more Git", () => withControllerAuditState(async () => {
  const { h, repo, root } = await realWorktreeLane("mixed-mode-expiry", BUILD_ONLY as never);
  const { settleProvisioningJobsForTests } = await import("./provisioningJob");
  const original = h.ports.provisionExec!;
  const entered = latch(), reply = latch(), legacy = latch();
  let wall = Date.parse("2026-11-24T10:00:00Z"), reads = 0;
  h.ports.now = () => new Date(wall).toISOString();
  h.ports.provisionExec = async (command, args, cwd, signal, options) => {
    if (command === "git" && args.includes("--git-common-dir") && ++reads === 1) {
      entered.resolve();
      await reply.promise;
    }
    return original(command, args, cwd, signal, options);
  };
  const create = async (task: string) => (await createPipelineFromRequest({
    task, repoDir: repo, publication: "internal", stages: BUILD_ONLY as never,
  }, h.ports)).pipeline!;
  try {
    const held = await create("A lane held by legacy work");
    await tickPipelinesController([], h.ports);
    await until(entered.promise);
    const active = (await findControllerPipeline(held.id))!.provisioningJob!;
    expect(active.status).toBe("running");
    await settleProvisioningJobsForTests();
    reply.resolve();
    expect(startPipelineControllerJob(held.id, () => legacy.promise, async () => "held")).toBe(true);
    wall = active.deadlineAt - 1;
    await tickPipelinesController([], h.ports);
    expect((await findControllerPipeline(held.id))?.provisioningJob?.token).toBe(active.token);
    expect(reads).toBe(1);
    wall++;
    await tickPipelinesController([], h.ports);
    const expired = await findControllerPipeline(held.id);
    expect(expired?.provisioningJob).toMatchObject({ status: "waiting", interruption: {
      reason: "provision-step-timeout", observedAt: wall, step: active.step,
    } });
    expect(expired?.provisioningJob?.token).not.toBe(active.token);
    expect(reads).toBe(1);
    const peer = await create("An independent lane can advance");
    await driveProvisioning(h.ports, async () => (await findControllerPipeline(peer.id))?.state === "running");
    expect((await findControllerPipeline(held.id))?.runs[0]?.attempts).toHaveLength(0);
    expect((await findControllerPipeline(held.id))?.provisioningJob?.token).toBe(expired?.provisioningJob?.token);
  } finally {
    reply.resolve();
    legacy.resolve();
    await settleProvisioningJobsForTests();
    await settlePipelineControllerJobs();
    await settlePipelineStopReadLanes();
    await removeProvisioningFixture(root);
  }
}), 18_000);

test.skipIf(process.platform !== "linux")("a cache waiter identifies the v1 worker that owns the physical fence", () => withControllerAuditState(async () => {
  const { h, git, repo, root } = await realWorktreeLane("identified-cache-holder", BUILD_ONLY as never);
  const received = latch(), finish = latch();
  let armed = false;
  let closeSupply: (() => Promise<void>) | undefined;
  try {
    closeSupply = await seedProvisioningPackage(repo, root, { ...process.env, BUN_INSTALL_CACHE_DIR: path.join(root, "lockfile-cache") }, process.execPath, async () => {
      if (!armed) return;
      received.resolve();
      await finish.promise;
    });
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "fixture cache inputs");
    await git(repo, "push", "origin", "main");
    delete h.ports.provisionExec;
    h.ports.now = () => new Date().toISOString();
    const create = async (task: string) => (await createPipelineFromRequest({
      task, repoDir: repo, publication: "internal", stages: BUILD_ONLY as never,
    }, h.ports)).pipeline!;
    armed = true;
    const owner = await create("Hold the actual dependency install");
    await driveProvisioning(h.ports, async () => (await findControllerPipeline(owner.id))?.provisioningJob?.cacheOwner !== undefined);
    await until(received.promise, 5_000);
    const holder = (await findControllerPipeline(owner.id))!.provisioningJob!;
    const waiter = await create("Wait for the same physical dependency cache");
    await driveProvisioning(h.ports, async () => (await findControllerPipeline(waiter.id))?.provisioningJob?.step === "waitingForCache");
    const waiting = (await findControllerPipeline(waiter.id))!.provisioningJob!;
    expect(waiting.cacheWaitIdentity).toBe(holder.cacheOwner!.identity);
    expect(waiting.waitReason).toBe("waiting-for-cache-holder");
    expect(waiting.deadlineAt - waiting.since).toBe(180_000);
    finish.resolve();
    await driveProvisioning(h.ports, async () => (await findControllerPipeline(owner.id))?.state === "running");
    await driveProvisioning(h.ports, async () => (await findControllerPipeline(waiter.id))?.state === "running");
  } finally {
    finish.resolve();
    await (await import("./provisioningJob")).settleProvisioningJobsForTests();
    await closeSupply?.();
    await settlePipelineControllerJobs();
    await settlePipelineStopReadLanes();
    await removeProvisioningFixture(root);
  }
}), 25_000);

test.skipIf(process.platform !== "linux")("a fresh controller waits for the surviving pre-registration Git writer and adopts its checkout", () =>
  withControllerAuditState(async () => {
    const { h, repo, git, root } = await realWorktreeLane("surviving-add-writer", BUILD_ONLY as never);
    const nativeGit = Bun.which("git", { PATH: "/usr/bin:/bin" });
    if (!nativeGit) throw new Error("native fixture Git is unavailable");
    const shim = path.join(root, "git");
    const writes = path.join(root, "add-dispatches");
    const release = path.join(root, "release-add");
    const launches = path.join(root, "first-children");
    const end = path.join(root, "end-controller");
    const lane = (await createPipelineFromRequest({ task: "Adopt a checkout after the controller exits",
      repoDir: repo, publication: "internal", stages: BUILD_ONLY as never }, h.ports)).pipeline!;
    fs.writeFileSync(shim, `#!/bin/bash
set -eu
if [[ " $* " == *" worktree add "* && " $* " == *" $FIXTURE_TARGET "* ]]; then
  readlink "/proc/$$/fd/3" > "$FIXTURE_WRITES.fd" || true
  printf '%s\\n' "$$" >> "$FIXTURE_WRITES"
  stop=$((SECONDS + 20))
  until [[ -e "$FIXTURE_RELEASE" ]]; do
    [[ $SECONDS -lt $stop ]] || exit 82
    sleep 0.02
  done
fi
exec "$FIXTURE_GIT" "$@"
`, { mode: 0o700 });
    const start = () => {
      const child = Bun.spawn([process.execPath, "--no-env-file", path.join(import.meta.dir, "fixtures", "provisionControllerProcess.ts")], {
        env: { ...process.env, PATH: `${root}:${process.env.PATH!.split(path.delimiter).filter(part => !part.includes("agent-git-hooks")).join(path.delimiter)}`,
          FIXTURE_TARGET: lane.worktreeDir, FIXTURE_WRITES: writes, FIXTURE_RELEASE: release, FIXTURE_GIT: nativeGit,
          LLV_PROVISION_PROCESS_FIXTURE: JSON.stringify({ lane: lane.id, state: process.env.LLV_STATE_DIR, launches, end }),
        }, stdout: "pipe", stderr: "pipe",
      });
      const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
      return { child, output };
    };
    const done = async (predicate: () => Promise<boolean> | boolean) => {
      const deadline = performance.now() + 9_000;
      while (!await predicate()) {
        if (performance.now() >= deadline) throw new Error("add writer fixture did not converge");
        await Bun.sleep(20);
      }
    };
    const first = start();
    let successor: ReturnType<typeof start> | undefined;
    let peerId: string | undefined;
    try {
      await done(() => fs.existsSync(writes));
      const slot = (await findControllerPipeline(lane.id))?.provisioningJob;
      expect(slot?.step).toBe("creatingCheckout");
      expect(slot?.admittedAdd).toBeDefined();
      expect(fs.existsSync(lane.worktreeDir)).toBe(false);
      const fence = path.join(process.env.LLV_STATE_DIR!, "controller-locks", "add", String(slot!.admittedAdd!.stripe));
      expect(fs.readFileSync(writes + ".fd", "utf8").trim()).toBe(fence);
      expect(Bun.spawnSync(["flock", "-n", fence, "true"]).exitCode).toBe(1);
      first.child.kill("SIGKILL");
      await first.child.exited;
      expect(Bun.spawnSync(["flock", "-n", fence, "true"]).exitCode).toBe(1);
      successor = start();
      await done(async () => (await findControllerPipeline(lane.id))?.provisioningJob?.step === "waitingForCheckoutWriter");
      expect((await findControllerPipeline(lane.id))?.provisioningJob?.since).toBe(slot?.admittedAdd?.since);
      const peer = (await createPipelineFromRequest({ task: "Start another checkout while Git holds the writer fence",
        repoDir: repo, publication: "internal", stages: BUILD_ONLY as never }, h.ports)).pipeline!;
      peerId = peer.id;
      await done(async () => (await findControllerPipeline(peer.id))?.state === "running");
      expect(fs.readFileSync(writes, "utf8").trim().split("\n")).toHaveLength(1);
      fs.writeFileSync(release, "");
      expect(await successor.child.exited, (await successor.output).join("\n")).toBe(0);
      expect((await findControllerPipeline(lane.id))?.provisioningJob).toBeUndefined();
      expect((await findControllerPipeline(lane.id))?.runs[0]?.attempts).toHaveLength(1);
      expect(await git(lane.worktreeDir, "rev-parse", "HEAD")).toBe(slot!.plan!.expectedHead!);
      expect(fs.readFileSync(writes, "utf8").trim().split("\n")).toHaveLength(1);
      expect(fs.readFileSync(launches, "utf8").trim().split("\n").filter(line => line === lane.worktreeDir)).toHaveLength(1);
    } catch (error) {
      const row = await findControllerPipeline(lane.id);
      const peer = peerId ? await findControllerPipeline(peerId) : null;
      fs.writeFileSync(end, "");
      const output = successor ? (await successor.output).join("\n").split("\n").slice(-28).join("\n") : "";
      throw new Error(`${String(error)}; ${row?.state} ${row?.provisioningJob?.step} ${row?.stateDetail}; peer ${peer?.state} ${peer?.stateDetail}\n${output}`);
    } finally {
      fs.writeFileSync(release, "");
      fs.writeFileSync(end, "");
      for (const process of [first, successor]) {
        if (!process) continue;
        if (process.child.exitCode === null && process.child.signalCode === null) process.child.kill("SIGTERM");
        await process.child.exited;
        await process.output;
      }
      await removeProvisioningFixture(root);
    }
  }), 32_000);

test.skipIf(process.platform !== "linux")("a lost cache permit reply reaps the leased worker and releases the native fence", () =>
  withControllerAuditState(async () => {
    const { h, git, repo, root } = await realWorktreeLane("worker-reply-loss", BUILD_ONLY as never);
    const held = latch(), late = latch();
    let closeSupply: (() => Promise<void>) | undefined;
    let wall = Date.now(), monotonic = 0, requests = 0, installs = 0;
    const timers = new Set<{ at: number; run: () => void }>();
    const advance = (ms: number) => {
      wall += ms;
      monotonic += ms;
      for (const timer of [...timers]) if (timer.at <= monotonic) {
        timers.delete(timer);
        timer.run();
      }
    };
    const fence = path.join(repo, ".git", "delegatus-dependencies", "v4", "owner.lock");
    const probe = () => Bun.spawnSync(["flock", "-n", fence, "true"]).exitCode;
    try {
      closeSupply = await seedProvisioningPackage(repo, root,
        { ...process.env, BUN_INSTALL_CACHE_DIR: path.join(root, "lockfile-cache") }, process.execPath, () => { installs++; });
      installs = 0;
      await git(repo, "add", ".");
      await git(repo, "commit", "-m", "fixture cache permit inputs");
      await git(repo, "push", "origin", "main");
      delete h.ports.provisionExec;
      h.ports.now = () => new Date(wall).toISOString();
      h.ports.provisionClock = { wallMs: () => wall, monotonicMs: () => monotonic,
        arm(delay, run) {
          const timer = { at: monotonic + delay, run };
          timers.add(timer);
          return () => { timers.delete(timer); };
        } };
      h.ports.provisionToolchainReply = async (_id, type) => {
        if (type !== "cacheAcquired" || ++requests !== 1) return;
        held.resolve();
        await late.promise;
      };
      const lane = (await createPipelineFromRequest({ task: "Recover the leased worker after a lost reply", repoDir: repo,
        publication: "internal", stages: BUILD_ONLY as never }, h.ports)).pipeline!;
      await driveProvisioning(h.ports, async () => (await findControllerPipeline(lane.id))?.provisioningJob?.cacheOwner !== undefined);
      await until(held.promise);
      const original = (await findControllerPipeline(lane.id))!.provisioningJob!;
      expect(original).toMatchObject({ step: "preparingToolchain", status: "running" });
      expect(probe()).toBe(1);
      expect(installs).toBe(0);
      advance(original.deadlineAt - wall - 1);
      expect(probe()).toBe(1);
      advance(1);
      await driveProvisioning(h.ports, async () => (await findControllerPipeline(lane.id))?.provisioningJob?.status === "waiting" && probe() === 0);
      const waiting = (await findControllerPipeline(lane.id))!.provisioningJob!;
      expect(waiting.interruption).toMatchObject({ step: "preparingToolchain", reason: "provision-step-timeout" });
      expect(installs).toBe(0);
      advance(waiting.retryAt! - wall);
      await driveProvisioning(h.ports, async () => (await findControllerPipeline(lane.id))?.runs[0]?.attempts[0]?.startedAt != null);
      late.resolve();
      await tickPipelinesController([], h.ports);
      expect((await findControllerPipeline(lane.id))?.runs[0]?.attempts).toHaveLength(1);
      expect(requests).toBe(2);
      expect(installs).toBe(1);
      expect((await git(repo, "worktree", "list", "--porcelain")).split("\n")
        .filter(line => line === `worktree ${lane.worktreeDir}`)).toHaveLength(1);
    } finally {
      late.resolve();
      await (await import("./provisioningJob")).settleProvisioningJobsForTests();
      await closeSupply?.();
      await settlePipelineControllerJobs();
      await settlePipelineStopReadLanes();
      await removeProvisioningFixture(root);
    }
  }), 26_000);

test.skipIf(process.platform !== "linux").each(["workspace", "recursive-workspace", "single-package"] as const)(
  "the controller starts one stage with a private %s installation", layout => withControllerAuditState(async () => {
    const { h, git, repo, root } = await realWorktreeLane("private-install", BUILD_ONLY as never);
    let closeSupply: (() => Promise<void>) | undefined;
    try {
      const env = { ...process.env, BUN_INSTALL_CACHE_DIR: path.join(root, "lockfile-cache") };
      closeSupply = await seedProvisioningPackage(repo, root, env, process.execPath, undefined, "private-install-fixture");
      const install = async (cwd: string, ...args: string[]) => {
        const child = Bun.spawn([process.execPath, "--no-env-file", "install", ...args], {
          cwd, env, stdout: "pipe", stderr: "pipe", timeout: 8_000,
        });
        const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
        expect(code, error).toBe(0);
      };
      const member = "apps/web";
      const secondMember = "apps/worker";
      const excludedMember = layout === "recursive-workspace" ? "apps/example/child" : "apps/example";
      const hiddenMember = "apps/.example";
      const workspace = layout !== "single-package";
      if (workspace) {
        const { dependencies } = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
        for (const [dir, name] of [[member, "fixture-web"], [secondMember, "fixture-worker"],
          [excludedMember, "fixture-example"], [hiddenMember, "fixture-hidden"]]) {
          fs.mkdirSync(path.join(repo, dir), { recursive: true });
          fs.writeFileSync(path.join(repo, dir, "package.json"), JSON.stringify({ name, dependencies }));
        }
        fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({
          name: "private-install-fixture",
          workspaces: layout === "recursive-workspace" ? ["**", "!apps/example/**", "!apps/web", member] : ["apps/*", "!apps/example"],
        }));
        fs.writeFileSync(path.join(repo, "bunfig.toml"), '[install]\nlinker = "isolated"\n');
        await install(repo, "--lockfile-only", "--ignore-scripts");
      }
      await git(repo, "add", ".");
      await git(repo, "commit", "-m", "private dependency fixture");
      const base = await git(repo, "rev-parse", "HEAD");
      const control = path.join(root, "control");
      const archive = path.join(root, "fixture.tar");
      await git(repo, "archive", "-o", archive, base);
      fs.mkdirSync(control);
      expect(Bun.spawnSync(["tar", "-xf", archive, "-C", control]).exitCode).toBe(0);
      await install(control, "--frozen-lockfile");
      delete h.ports.provisionExec;
      let wallOffset = 0;
      h.ports.now = () => new Date(Date.now() + wallOffset).toISOString();
      const lane = (await createPipelineFromRequest({ task: "Start a stage with private dependencies", repoDir: repo,
        baseRef: base, publication: "internal", stages: BUILD_ONLY as never }, h.ports)).pipeline!;
      let launched = 0;
      const spawn = h.ports.spawnAgent;
      h.ports.spawnAgent = async (input, reserve) => {
        const result = await spawn(input, reserve);
        if (input.cwd === lane.worktreeDir) {
          const directories = workspace ? [member, secondMember] : [""];
          for (const dir of directories) {
            const child = Bun.spawnSync([process.execPath, "--no-env-file", "-e",
              'if (require("provision-fixture-dependency/package.json").version !== "1.0.0") process.exit(1)'],
            { cwd: path.join(input.cwd, dir), timeout: 5_000 });
            expect(child.exitCode, child.stderr.toString()).toBe(0);
          }
          launched++;
        }
        return result;
      };
      await driveProvisioning(h.ports, async () => {
        const row = await findControllerPipeline(lane.id);
        const slot = row?.provisioningJob;
        if (slot?.step === "waitingForLegacyInstaller" && slot.status === "waiting" && !slot.legacyWriter && slot.retryAt !== undefined) {
          // Let an incomplete machine process census take its ordinary retry.
          wallOffset = Math.max(wallOffset, slot.retryAt - Date.now());
        }
        return row?.state === "needs_decision" || row?.runs[0]?.attempts[0]?.state === "running";
      });
      const row = (await findControllerPipeline(lane.id))!;
      expect(row.state, row.stateDetail ?? "").toBe("running");
      expect(row.provisioningJob).toBeUndefined();
      expect(row.runs[0]?.attempts).toHaveLength(1);
      expect(launched).toBe(1);
      if (workspace) {
        expect(fs.existsSync(path.join(lane.worktreeDir, excludedMember, "node_modules"))).toBe(false);
        expect(fs.existsSync(path.join(lane.worktreeDir, hiddenMember, "node_modules"))).toBe(false);
      }
    } finally {
      await settleProvisioningJobsForTests();
      await closeSupply?.();
      await settlePipelineControllerJobs();
      await settlePipelineStopReadLanes();
      await removeProvisioningFixture(root);
    }
  }), 26_000,
);

test("the base fetch keeps its 60 s Git timeout instead of the step's remaining budget", () => withControllerAuditState(async () => {
  const { h, repo, root } = await realWorktreeLane("fetch-timeout-contract", BUILD_ONLY as never);
  const timeouts: Array<number | undefined> = [];
  try {
    delete h.ports.provisionExec;
    const execute = h.ports.exec;
    h.ports.exec = async (command, args, cwd, env, options) => {
      if (command === "git" && args[0] === "fetch") timeouts.push((options as { timeoutMs?: number } | undefined)?.timeoutMs);
      return execute(command, args, cwd, env, options);
    };
    const lane = (await createPipelineFromRequest({ task: "Fetch with the documented timeout", repoDir: repo,
      publication: "internal", stages: BUILD_ONLY as never }, h.ports)).pipeline!;
    await driveProvisioning(h.ports, async () => (await findControllerPipeline(lane.id))?.state === "running");
    expect(timeouts).toEqual([60_000]);
  } finally {
    await settleProvisioningJobsForTests();
    await settlePipelineControllerJobs();
    await settlePipelineStopReadLanes();
    await removeProvisioningFixture(root);
  }
}), 20_000);
