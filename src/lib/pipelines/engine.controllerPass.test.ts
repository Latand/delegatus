import { AgentRegistry, expect, test, harness, boardTask, saveTasks, create, createPipelineFromRequest, BUILD_ONLY, loadPipelines, savePipelines, tickPipelines, pipelineIdentity, publishHarness, Database, path, fs, spawn, realWorktreeLane, stopFixtureProcess, defaultPipelinePorts, crypto, registerPipelineTick, reserveActivationOnly } from "./engine.fixture";
import { FlowPipelineController, type FlowPipelineControllerHeartbeat } from "./controller";
import { pipelinePublicationFence } from "./git";
import { requestPipelineTick } from "./controllerSignal";
import { PARKED_BACKSTOP_MS, tickPipelinesController } from "./controllerPass";
import { settlePipelineStopReadLanes } from "./controllerStopRead";
import { latch, until, withControllerAuditState } from "./fixtures/ownedStageControl";
import { controllerCapacityAvailable, forgetControllerCapacityWait, handoffWaitDetail, pipelineControllerJobLanes, settlePipelineControllerJobs, startPipelineControllerJob, takePipelineControllerJobChanges, takeControllerCapacityGrants, waitForControllerCapacity, waitForPipelineControllerJob } from "./controllerJobs";
import { controllerAttemptWindow, controllerOtherTerminalHosts, controllerHostHasLiveWork, controllerFlowAttached, acknowledgePipelineControllerWork, archiveSettledPipelines, controllerPipelineVersion, findControllerPipeline, pipelineControllerReady, selectControllerPipelines, selectExcludedProvisioning, selectPipelineControllerWork, withPipelineMutation, withDeliveryMutationAsync, withPipelineControllerMutation, controllerUnclaimedPublications, PipelineStoreError } from "./store";
import { SqliteStateCollection, StateSnapshotChangedError, resetStateReadonlyConnectionCountForTests, stateReadonlyConnectionCountForTests } from "@/lib/state/sqliteStateStore";
import { setSystemTime, spyOn } from "bun:test";
import { performanceSpans, performanceSites } from "@/lib/performanceSpans";
import { instanceCpuAdmissionFile, instanceCpuAdmissionQueue } from "@/lib/runtime/cpuAdmissionScope";
import { stateDir } from "@/lib/configDir";
import { withControllerPipelineScope } from "./controllerScope";
import { CpuAdmissionQueue } from "@/lib/runtime/cpuAdmission";
import { DEFAULT_CPU_PRESSURE_POLICY } from "@/lib/runtime/cpuPressure";
import { currentOperationLease, OperationLease, OperationLeaseExpiredError } from "@/lib/operationLease";
import { settleProvisioningJobsForTests, waitForProvisioningJobsForTests } from "./provisioningJob";
import { captureProcessIdentity, processIdentityMayRun, type ProcessIdentity } from "@/lib/processIdentity";
import { procBackend } from "@/lib/proc";
import { ownFixtureTree, stopFixtureIdentity, stopFixtureTree } from "@/lib/testing/fixtureProcess";

async function committing(publication: "internal" | "remote-branch" = "internal") {
  const h = harness();
  await create(h.ports, BUILD_ONLY as never, { publication });
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const lane = loadPipelines()[0]!;
  lane.cursor!.state = "committing";
  Object.assign(lane.runs[0]!.attempts[0]!, { state: "committing", verdict: { status: "pass" } });
  savePipelines([lane]);
  return { h, lane };
}

test.each(["never", "late-write"] as const)("an expired controller abandons a %s await and the next tick admits and launches the waiting stage", async mode => {
  const h = harness();
  let stageNow = Date.parse("2026-10-20T00:00:00.000Z"), eligible = false;
  h.ports.now = () => new Date(stageNow).toISOString();
  const queue = new CpuAdmissionQueue(path.join(process.env.LLV_STATE_DIR!, `hung-pass-${mode}.sqlite`), () => stageNow);
  const keys = new Set<string>();
  h.ports.cpuPressureHold = (key, priority) => {
    if (key === undefined) throw new Error("missing stage CPU admission key");
    keys.add(key);
    const wait = queue.check(key, eligible, undefined, true, priority);
    return wait ? { since: wait.since, avg10: 90, deferred: false, policy: DEFAULT_CPU_PRESSURE_POLICY, queue: wait } : null;
  };
  await create(h.ports, BUILD_ONLY as never);
  await tickPipelines([], h.ports); await tickPipelines([], h.ports);
  expect(h.spawnInputs).toHaveLength(0);
  expect(keys.size).toBe(1);
  const entered = latch(), release = latch(), lateSettled = latch();
  const timers: Array<{ active: boolean; callback: () => void }> = [];
  const logs: string[] = [];
  let now = 0, admissions = 0, lateError: unknown;
  h.ports.cpuAdmissionReconcile = async () => {
    if (++admissions !== 1) { queue.reconcile("stage:", keys); return; }
    if (mode === "never") { entered.resolve(); await new Promise<void>(() => {}); return; }
    await withPipelineMutation(async (rows, persist) => {
      entered.resolve();
      await release.promise;
      try {
        rows[0]!.state = "paused";
        await persist([rows[0]!]);
      } catch (error) { lateError = error; throw error; }
      finally { lateSettled.resolve(); }
    });
  };
  const controller = new FlowPipelineController({
    tickPipelines: entries => tickPipelinesController(entries, h.ports),
    now: () => now,
    scan: async () => ({ files: [], complete: false }),
    scheduleTimeout: callback => { const timer = { active: true, callback }; timers.push(timer); return timer; },
    clearTimeout: timer => { (timer as typeof timers[number]).active = false; },
    log: message => { logs.push(message); },
  }, { phaseDeadlineMs: 500, maxPasses: 1 });
  try {
    const first = controller.tick();
    await until(entered.promise);
    now = 500;
    timers.find(timer => timer.active)!.callback();
    await until(first);
    eligible = true; stageNow += 5_000;
    await until(controller.poll());
    expect(admissions).toBeGreaterThan(1);
    expect(h.spawnInputs).toHaveLength(1);
    expect(logs.some(line => line.includes("port.cpuAdmissionReconcile"))).toBe(true);
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.state).toBe("running");
    if (mode === "late-write") {
      release.resolve();
      await until(lateSettled.promise);
      expect(lateError).toBeInstanceOf(Error);
      expect((lateError as Error).message).toBe("controller pass deadline exceeded");
      expect(loadPipelines()[0]!.state).toBe("running");
      await until(controller.poll());
      expect(h.spawnInputs).toHaveLength(1);
    }
    const db = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"), { readonly: true });
    try { expect(db.query("SELECT count(*) AS n FROM state_leases").get()).toEqual({ n: 0 }); }
    finally { db.close(); }
  } finally { release.resolve(); await settlePipelineControllerJobs(); queue.close(); }
});

test("an in-flight reserved launch retains custody across pass expiry and settles without redispatch", async () => {
  const h = harness();
  let stageNow = Date.parse("2026-10-20T00:00:00.000Z"), eligible = false;
  h.ports.now = () => new Date(stageNow).toISOString();
  const queue = new CpuAdmissionQueue(path.join(process.env.LLV_STATE_DIR!, "expired-reservation.sqlite"), () => stageNow);
  const keys = new Set<string>();
  h.ports.cpuPressureHold = (key, priority) => {
    if (key === undefined) throw new Error("missing stage CPU admission key");
    keys.add(key);
    const wait = queue.check(key, eligible, undefined, true, priority);
    return wait ? { since: wait.since, avg10: 90, deferred: false, policy: DEFAULT_CPU_PRESSURE_POLICY, queue: wait } : null;
  };
  await create(h.ports, BUILD_ONLY as never);
  await tickPipelines([], h.ports); await tickPipelines([], h.ports);
  expect(h.spawnInputs).toHaveLength(0);
  const entered = latch(), release = latch(), settled = latch();
  let receiptState: "starting" | "failed" = "starting";
  let dispatches = 0, receiptReads = 0;
  h.ports.spawnReceipt = launchId => {
    if (launchId !== "launch-expired") return null;
    receiptReads++;
    return { state: receiptState } as never;
  };
  h.ports.spawnAgent = async (_input, onReserved) => {
    dispatches++;
    await onReserved({ launchId: "launch-expired", conversationId: "conversation-expired", accountId: "fixture-account" });
    entered.resolve();
    try { await release.promise; throw new OperationLeaseExpiredError(); }
    finally { settled.resolve(); }
  };
  const timers: Array<{ active: boolean; callback: () => void }> = [];
  let now = 0;
  const controller = new FlowPipelineController({
    tickPipelines: entries => tickPipelinesController(entries, h.ports),
    now: () => now,
    scan: async () => ({ files: [], complete: false }),
    scheduleTimeout: callback => { const timer = { active: true, callback }; timers.push(timer); return timer; },
    clearTimeout: timer => { (timer as typeof timers[number]).active = false; },
    log: () => {},
  }, { phaseDeadlineMs: 500, maxPasses: 1 });
  try {
    eligible = true; stageNow += 5_000;
    const first = controller.tick();
    await until(entered.promise);
    now = 500;
    timers.find(timer => timer.active)!.callback();
    await until(first);
    const reserved = loadPipelines()[0]!.runs[0]!.attempts[0]!;
    expect(reserved.activation?.phase).toBe("dispatching");
    receiptState = "failed";
    release.resolve();
    await until(settled.promise);

    await until(controller.poll());
    const reconciled = loadPipelines()[0]!.runs[0]!.attempts[0]!;
    expect(reconciled.activation).toBeUndefined();
    expect(receiptReads).toBeGreaterThan(0);
    expect(dispatches).toBe(1);
  } finally { release.resolve(); await settlePipelineControllerJobs(); queue.close(); }
});

test("a waiting production publisher releases its settlement permit for another passed stage", () => withControllerAuditState(async () => {
  const publishers: Array<Awaited<ReturnType<typeof committing>> & {
    publication: ReturnType<typeof publishHarness>; exec: ReturnType<typeof harness>["ports"]["exec"];
  }> = [];
  for (let n = 0; n < 4; n++) {
    const lane = await committing("remote-branch");
    const publication = publishHarness(lane.h);
    publishers.push({ ...lane, publication, exec: lane.h.ports.exec });
  }
  const { h, lane } = await committing();
  lane.delivery = undefined;
  lane.state = "paused";
  const records = () => [...publishers.map(publisher => publisher.lane), lane];
  savePipelines(records());
  const release = latch(), entered = latch();
  const localExec = h.ports.exec, pushes = new Map<string, number>();
  let active = 0, maximum = 0;
  h.ports.exec = async (command, args, cwd, env, options) => {
    const publisher = publishers.find(row => row.lane.worktreeDir === cwd);
    if (publisher) {
      // Each fixture port must answer for its own checkout; the shared store
      // also contains its siblings and cannot supply a positional branch.
      if (args[0] === "branch" && args[1] === "--show-current")
        return { code: 0, stdout: publisher.lane.branch + "\n", stderr: "" };
      if (args[0] === "symbolic-ref")
        return { code: 0, stdout: `refs/heads/${publisher.lane.branch}\n`, stderr: "" };
      if (args[0] === "ls-remote") return { code: 0, stdout: publisher.publication.remote()
        ? `${publisher.publication.remote()}\trefs/heads/${publisher.lane.branch}\n` : "", stderr: "" };
      if (args[0] === "push") {
        pushes.set(publisher.lane.id, (pushes.get(publisher.lane.id) ?? 0) + 1);
        maximum = Math.max(maximum, ++active);
        if (active === 4) entered.resolve();
        try { await release.promise; } finally { active--; }
      }
      return publisher.exec(command, args, cwd, env, options);
    }
    if (cwd === lane.worktreeDir && args[0] === "branch" && args[1] === "--show-current")
      return { code: 0, stdout: lane.branch + "\n", stderr: "" };
    if (cwd === lane.worktreeDir && args[0] === "symbolic-ref")
      return { code: 0, stdout: `refs/heads/${lane.branch}\n`, stderr: "" };
    return localExec(command, args, cwd, env, options);
  };
  try {
    await tickPipelinesController([], h.ports);
    // A pass defers a lane whose state lease is briefly held by a sibling's
    // publication; the next pass starts it while the earlier pushes stay held.
    for (let pass = 0; pass < 5 && active < 4; pass++) {
      await Promise.race([entered.promise, new Promise(resolve => setTimeout(resolve, 1_000))]);
      if (active < 4) await tickPipelinesController([], h.ports);
    }
    await until(entered.promise, 10_000);
    const current = loadPipelines();
    current.find(row => row.id === lane.id)!.state = "running";
    savePipelines(current);
    await tickPipelinesController([], h.ports);
    await withControllerPipelineScope([lane.id], async () => {
      await new Promise<void>((resolve, reject) => {
        const deadline = setTimeout(() => { clearInterval(check); reject(new Error("independent settlement was starved")); }, 5000);
        const check = setInterval(() => {
          if (loadPipelines().find(row => row.id === lane.id)!.runs[0]!.attempts[0]!.state === "passed") {
            clearInterval(check); clearTimeout(deadline); resolve();
          }
        }, 10);
      });
    });
    expect(loadPipelines().find(row => row.id === lane.id)!.lastPassedCommit).toBe(lane.lastPassedCommit);
    expect(active).toBe(4);
    expect(maximum).toBe(4);
  } finally { release.resolve(); await settlePipelineControllerJobs(); }
  expect([...pushes.values()]).toEqual([1, 1, 1, 1]);
  for (const publisher of publishers) expect(loadPipelines().find(row => row.id === publisher.lane.id)!.delivery!.operation!.result?.ok).toBe(true);
}), 60_000);

test.each(["settlement", "publication"] as const)("an unchanged %s slot release wakes a fifth passed lane", async pool => {
  const { h, lane } = await committing("remote-branch");
  const publication = publishHarness(h);
  const releases = Array.from({ length: 4 }, () => latch());
  let now = "2026-10-29T08:00:00.000Z";
  h.ports.now = () => now;
  const detail = `passed-stage handoff waiting for the ${pool} pool since ${now}`;
  const current = () => loadPipelines().find(row => row.id === lane.id)!;
  let unregister: (() => void) | undefined;
  try {
    for (const [index, release] of releases.entries()) {
      expect(startPipelineControllerJob(`held-${index}`, () => release.promise, async () => "unchanged", pool)).toBe(true);
    }
    await tickPipelinesController([], h.ports);
    await waitForPipelineControllerJob(lane.id, "settlement");
    const waiting = current();
    expect(waiting.stateDetail).toBe(detail);
    now = "2026-10-30T08:00:00.000Z";
    await tickPipelinesController([], h.ports);
    await waitForPipelineControllerJob(lane.id, "settlement");
    expect(current()).toMatchObject({ state: "running", stateDetail: detail, lastPassedCommit: waiting.lastPassedCommit,
      delivery: { epoch: waiting.delivery!.epoch }, cursor: waiting.cursor! });
    expect(current().delivery?.operation).toEqual(waiting.delivery?.operation);
    const wake = latch();
    unregister = registerPipelineTick(async () => { wake.resolve(); });
    releases[0]!.resolve();
    await until(wake.promise);
    await tickPipelinesController([], h.ports);
    await waitForPipelineControllerJob(lane.id, "settlement");
    expect(current().delivery?.operation).toMatchObject({ state: "settled", sha: publication.passedSha,
      ...(pool === "publication" ? { reservationId: waiting.delivery!.operation!.id } : {}), result: { ok: true, remote: "published" } });
    expect(publication.order.filter(item => item.startsWith("push:"))).toHaveLength(1);
    expect(h.spawnInputs).toHaveLength(1);
  } finally {
    unregister?.();
    for (const release of releases) release.resolve();
    await settlePipelineControllerJobs();
  }
});

test("a standalone publisher uses the last publication slot while settlement stays full", async () => {
  const { h, lane } = await committing("remote-branch");
  const publisher = publishHarness(h);
  lane.state = "paused";
  lane.lastPassedCommit = publisher.passedSha;
  publisher.setLocalHead(publisher.passedSha);
  publisher.setDirty(false);
  lane.delivery!.operation = { id: "standalone-reservation", state: "pending", epoch: lane.delivery!.epoch, sha: lane.lastPassedCommit };
  lane.delivery!.operation.fence = pipelinePublicationFence(lane);
  const joint = await committing("remote-branch");
  publishHarness(joint.h);
  const held = latch(), lastPublisher = latch();
  try {
    for (let i = 0; i < 4; i++) expect(startPipelineControllerJob(`publisher-${i}`,
      () => (i === 0 ? lastPublisher : held).promise, async () => "unchanged", "publication")).toBe(true);
    await tickPipelinesController([], joint.h.ports);
    await waitForPipelineControllerJob(joint.lane.id, "settlement");
    const waiting = loadPipelines()[0]!;
    expect(waiting.stateDetail).toContain("publication pool since");
    for (let i = 0; i < 4; i++) expect(startPipelineControllerJob(`settler-${i}`, () => held.promise, async () => "unchanged")).toBe(true);
    savePipelines([lane, waiting]);
    lastPublisher.resolve();
    await waitForPipelineControllerJob("publisher-0", "publication");
    await tickPipelinesController([], h.ports);
    await waitForPipelineControllerJob(lane.id, "publication");
    expect(publisher.order.filter(item => item.startsWith("push:"))).toHaveLength(1);
    expect(loadPipelines().find(row => row.id === lane.id)?.delivery?.operation).toMatchObject({
      reservationId: "standalone-reservation", state: "settled", result: { ok: true },
    });
    expect(loadPipelines().find(row => row.id === waiting.id)?.delivery?.operation).toEqual(waiting.delivery?.operation);
  } finally {
    forgetControllerCapacityWait(joint.lane.id, "publication");
    held.resolve(); lastPublisher.resolve(); await settlePipelineControllerJobs();
  }
});

test.each(["selection refusal", "closed backlog"] as const)("one unchanged release admits the oldest eligible waiter after %s", async mode => {
  const { h, lane } = await committing();
  const ids = mode === "selection refusal" ? ["busy", "oldest", "later"] : ["closed-1", "closed-2", "closed-3", "oldest"];
  const rows = ids.map((id, i) => {
    const row = structuredClone(lane);
    Object.assign(row, { id, ...pipelineIdentity(id, lane.task, lane.repoDir), delivery: undefined });
    row.stateDetail = `passed-stage handoff waiting for the settlement pool since 2026-10-29T08:00:0${i}.000Z`;
    return row;
  });
  savePipelines(rows);
  const releases = Array.from({ length: 4 }, () => latch());
  const busy = latch();
  const cleanup: Array<() => void> = [];
  try {
    for (const [index, release] of releases.entries())
      expect(startPipelineControllerJob(`slot-${index}`, () => release.promise, async () => "held")).toBe(true);
    for (const [i, id] of ids.entries()) waitForControllerCapacity(id, "settlement", `2026-10-29T08:00:0${i}.000Z`);
    if (mode === "closed backlog") {
      for (const row of rows.slice(0, -1)) {
        row.state = "closed";
        row.closedAt = h.ports.now();
        row.cursor = null;
      }
      savePipelines(rows);
    } else {
      expect(startPipelineControllerJob("busy", () => busy.promise, async () => "unchanged", "provisioning")).toBe(true);
    }
    releases[0]!.resolve();
    await waitForPipelineControllerJob("slot-0", "settlement");
    if (mode === "selection refusal") {
      const wake = latch();
      const unregister = registerPipelineTick(async () => { wake.resolve(); });
      const select = spyOn(SqliteStateCollection.prototype, "pipelineTickWork").mockImplementationOnce((_now, _excluded, _limit, preferred) => {
        expect(preferred).toEqual(["oldest"]);
        throw new PipelineStoreError("selection temporarily unavailable");
      });
      try {
        await tickPipelinesController([], h.ports);
        expect(select).toHaveBeenCalledTimes(1);
        await until(wake.promise);
      } finally { select.mockRestore(); unregister(); }
    }
    for (const expected of mode === "selection refusal" ? ["oldest", "later", "busy"] : ["oldest"]) {
      if (expected === "busy") { busy.resolve(); await waitForPipelineControllerJob("busy", "provisioning"); }
      const grants = await takeControllerCapacityGrants(expected === "busy" ? [] : ["busy"]);
      cleanup.push(...grants.map(grant => grant.release));
      expect(grants.map(grant => grant.id)).toEqual([expected]);
      expect(startPipelineControllerJob("new-arrival", async () => {}, async () => "held")).toBe(false);
      expect(startPipelineControllerJob(expected, async () => {
        const remaining = loadPipelines();
        remaining.find(row => row.id === expected)!.stateDetail = null;
        savePipelines(remaining);
      }, async () => "unchanged")).toBe(true);
      await waitForPipelineControllerJob(expected, "settlement");
      grants[0]!.release();
    }
  } finally {
    for (const id of ids) forgetControllerCapacityWait(id, "settlement");
    busy.resolve();
    for (const release of cleanup) release();
    for (const release of releases) release.resolve();
    await settlePipelineControllerJobs();
  }
});

test.each(["unreadable head", "early selection refusal"] as const)("a slot-release wake survives %s", async mode => {
  await withControllerAuditState(async () => {
    const { h, lane } = await committing();
    const oldest = { ...lane, stateDetail: "passed-stage handoff waiting for the settlement pool since 2026-10-29T08:00:00.000Z" };
    const peer = { ...structuredClone(lane), id: "readable-peer",
      ...pipelineIdentity("readable-peer", lane.task, lane.repoDir),
      delivery: undefined,
      stateDetail: "passed-stage handoff waiting for the settlement pool since 2026-10-29T08:00:01.000Z" };
    savePipelines(mode === "unreadable head" ? [oldest, peer] : [oldest]);
    const releases = Array.from({ length: 4 }, () => latch());
    const selected = latch();
    const preferred: string[] = [];
    let headReads = 0;
    let workReads = 0;
    const candidate = SqliteStateCollection.prototype.pipelineControllerCandidate;
    const selectWork = SqliteStateCollection.prototype.pipelineTickWork;
    const candidateSpy = spyOn(SqliteStateCollection.prototype, "pipelineControllerCandidate").mockImplementation(function (this: SqliteStateCollection<unknown>, key) {
      if (mode === "unreadable head" && key === oldest.id) {
        if (++headReads === 4) selected.resolve();
        throw new PipelineStoreError("waiter temporarily unreadable");
      }
      return candidate.call(this, key);
    });
    const workSpy = spyOn(SqliteStateCollection.prototype, "pipelineTickWork").mockImplementation(function (this: SqliteStateCollection<unknown>, now, ids, limit, grants) {
      if (mode === "early selection refusal" && ++workReads === 1) throw new PipelineStoreError("selection temporarily unavailable");
      const work = selectWork.call(this, now, ids, limit, grants);
      if (grants?.length) preferred.push(...grants);
      return work;
    });
    const controller = new FlowPipelineController({
      tickPipelines: async files => {
        const result = await tickPipelinesController(files, h.ports);
        const id = preferred[0];
        if (id) {
          const current = loadPipelines().find(row => row.id === id);
          // The granted job may already have settled when this pass returns:
          // the peer clone shares the head's stage branch, so its settlement
          // can stop at once with a branch-ownership decision. Any change to
          // its waiting row proves the job ran.
          const waiting = id === peer.id ? peer.stateDetail : oldest.stateDetail;
          if (pipelineControllerJobLanes().includes(id)
            || (current && (current.cursor?.state !== "committing" || current.stateDetail !== waiting))) selected.resolve();
        }
        return result;
      },
      now: () => 0, scan: async () => ({ files: [], complete: false }), log: () => {},
    }, { maxPasses: 1 });
    let lastTick = Promise.resolve();
    const unregister = registerPipelineTick(() => lastTick = controller.tick());
    try {
      for (const [i, release] of releases.entries()) {
        expect(startPipelineControllerJob(`held-${i}`, () => release.promise, async () => "unchanged")).toBe(true);
      }
      waitForControllerCapacity(oldest.id, "settlement", "2026-10-29T08:00:00.000Z");
      if (mode === "unreadable head") waitForControllerCapacity(peer.id, "settlement", "2026-10-29T08:00:01.000Z");
      releases[0]!.resolve();
      // A loaded runner can take seconds to reach the woken pass.
      await until(selected.promise, 10_000);
      expect(preferred[0]).toBe(mode === "unreadable head" ? peer.id : oldest.id);
      if (mode === "unreadable head") {
        expect(headReads).toBe(1);
        expect(loadPipelines().find(row => row.id === oldest.id)).toEqual(oldest);
      } else {
        expect(workReads).toBeGreaterThan(1);
      }
    } finally {
      unregister();
      try { await lastTick; }
      finally {
        candidateSpy.mockRestore(); workSpy.mockRestore();
        forgetControllerCapacityWait(oldest.id, "settlement");
        forgetControllerCapacityWait(peer.id, "settlement");
        for (const release of releases) release.resolve();
        await settlePipelineControllerJobs();
      }
    }
  });
});

function holdCapacityReadRetry() {
  const setTimer = globalThis.setTimeout;
  const pending: Array<() => void> = [];
  const timers = spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, ms: number) => {
    if (ms !== 1_000) return setTimer(callback, ms);
    const timer = setTimer(() => {}, 60_000);
    pending.push(() => { clearTimeout(timer); callback(); });
    return timer;
  }) as typeof setTimeout);
  return {
    fire() {
      expect(pending).toHaveLength(1);
      pending.shift()!();
    },
    dispose() {
      timers.mockRestore();
      for (const fire of pending) fire();
    },
  };
}

function settlementWaiter(lane: Awaited<ReturnType<typeof committing>>["lane"], id: string, since: string) {
  return { ...structuredClone(lane), id, ...pipelineIdentity(id, lane.task, lane.repoDir),
    delivery: undefined, stateDetail: handoffWaitDetail("settlement") + since };
}

test("an attempt-window read failure yields the only free settlement slot to a readable peer", () =>
  withControllerAuditState(async () => {
    const { h, lane } = await committing();
    const oldest = settlementWaiter(lane, "attempt-window-oldest", "2026-10-29T08:00:00.000Z");
    const peer = settlementWaiter(lane, "attempt-window-peer", "2026-10-29T08:00:01.000Z");
    h.ports.now = () => "2026-10-29T08:01:00.000Z";
    savePipelines([oldest, peer]);
    const current = (id: string) => loadPipelines().find(row => row.id === id)!;
    const exec = h.ports.exec;
    h.ports.exec = (command, args, cwd, env, options) => {
      const branch = cwd === peer.worktreeDir ? peer.branch : oldest.branch;
      if (args[0] === "branch" && args[1] === "--show-current") return { code: 0, stdout: branch + "\n", stderr: "" };
      if (args[0] === "symbolic-ref") return { code: 0, stdout: `refs/heads/${branch}\n`, stderr: "" };
      return exec(command, args, cwd, env, options);
    };
    const hold = latch();
    let oldestReads = 0, unreadable = true, wakes = 0;
    let expireRead: (() => void) | undefined;
    const originalWindow = SqliteStateCollection.prototype.pipelineAttemptWindow;
    const window = spyOn(SqliteStateCollection.prototype, "pipelineAttemptWindow").mockImplementation(function (this: SqliteStateCollection<unknown>, id, after, limit) {
      if (id === oldest.id) {
        oldestReads++;
        if (unreadable) throw new PipelineStoreError("attempt window temporarily unreadable");
        expireRead?.();
      }
      return originalWindow.call(this, id, after, limit);
    });
    const retry = holdCapacityReadRetry();
    const unregister = registerPipelineTick(async () => { wakes++; });
    const pass = async () => {
      await tickPipelinesController([], h.ports);
      await Promise.all([oldest.id, peer.id].map(id => waitForPipelineControllerJob(id, "settlement")));
      await new Promise<void>(resolve => setImmediate(resolve));
    };
    try {
      for (let i = 0; i < 3; i++)
        expect(startPipelineControllerJob(`attempt-window-slot-${i}`, () => hold.promise, async () => "held")).toBe(true);
      await pass();
      expect(oldestReads).toBe(1);
      expect(wakes).toBeGreaterThan(0);
      await pass();
      expect(oldestReads).toBe(1);
      expect(current(peer.id).runs[0]!.attempts[0]!.state).toBe("passed");
      expect(current(oldest.id)).toMatchObject({ stateDetail: oldest.stateDetail, cursor: oldest.cursor! });

      unreadable = false;
      const beforeRetry = wakes;
      retry.fire();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(wakes).toBe(beforeRetry + 1);
      const lease = new OperationLease();
      expireRead = () => lease.expire();
      const expired = await lease.run(() => tickPipelinesController([], h.ports)).catch(error => error);
      expect(expired).toBeInstanceOf(OperationLeaseExpiredError);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(wakes).toBe(beforeRetry + 1);
      expect(current(oldest.id)).toMatchObject({ stateDetail: oldest.stateDetail, cursor: oldest.cursor! });

      expireRead = undefined;
      retry.fire();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(wakes).toBe(beforeRetry + 2);
      await pass();
      expect(oldestReads).toBe(3);
      expect(current(oldest.id).runs[0]!.attempts[0]!.state).toBe("passed");
    } finally {
      unregister();
      retry.dispose();
      window.mockRestore();
      for (const id of [oldest.id, peer.id]) forgetControllerCapacityWait(id, "settlement");
      hold.resolve();
      await settlePipelineControllerJobs();
    }
  }), 20_000);

const capacityReadScenarios = [1, 2, 3].flatMap(count =>
  (count === 1 ? ["none"] : ["same pass", "next pass"]).flatMap(peerTurn =>
    ["during defer", "after defer"].flatMap(timer =>
      ["absent", "expires", "held provisioning acknowledgment"].map(barrier => [count, peerTurn, timer, barrier] as const))));
capacityReadScenarios.push([1, "none", "after defer", "expired provisioning acknowledgment"]);

test.each(capacityReadScenarios)(
  "a retry timer preserves bounded admission (%i waiters, peer %s, timer %s, barrier %s)",
  (count, peerTurn, timer, barrier) => withControllerAuditState(async () => {
    const stall = barrier === "expires";
    const expireProvisioningAck = barrier === "expired provisioning acknowledgment";
    const holdProvisioningAck = expireProvisioningAck || barrier === "held provisioning acknowledgment";
    const { h, lane } = await committing();
    const waiters = Array.from({ length: count }, (_, i) =>
      settlementWaiter(lane, `slow-defer-${i}`, `2026-10-29T08:00:0${i}.000Z`));
    const oldest = waiters[0]!;
    const peers = waiters.slice(1);
    const initialTime = Date.parse("2026-10-29T08:01:00.000Z");
    let elapsed = 0;
    h.ports.now = () => new Date(initialTime + elapsed).toISOString();
    const provisioningDeadlines = new Set<{ at: number; run: () => void; canceled: ReturnType<typeof latch> }>();
    h.ports.provisionClock = {
      wallMs: () => initialTime + elapsed,
      monotonicMs: () => elapsed,
      arm(delay, run) {
        const timer = { at: elapsed + delay, run, canceled: latch() };
        provisioningDeadlines.add(timer);
        return () => { provisioningDeadlines.delete(timer); timer.canceled.resolve(); };
      },
    };
    const advanceProvisioningTime = (by: number) => {
      elapsed += by;
      for (const timer of provisioningDeadlines) if (timer.at <= elapsed) {
        provisioningDeadlines.delete(timer);
        timer.run();
      }
    };
    const ordinaryLane = (id: string) => ({
      ...structuredClone(lane), id, ...pipelineIdentity(id, lane.task, lane.repoDir),
      state: "paused" as const, cursor: null, delivery: undefined,
    });
    // The four-row walk can reach a peer in the fault pass unless the three
    // ordinary rows fill it. This reproduces both earlier two-waiter cases.
    const filler = (peerTurn === "next pass" ? ["paused-a", "paused-b", "paused-c"] : []).map(ordinaryLane);
    const unrelated = ordinaryLane("unrelated-defer");
    const provisioning = {
      ...ordinaryLane("unrelated-provisioning"), state: "provisioning" as const,
      provisioningJob: {
        version: 1 as const, kind: "provision" as const, status: "waiting" as const, step: "resolvingRepository" as const,
        subject: "0".repeat(64), planSubject: "0".repeat(64), generation: 1, token: "unrelated-job",
        owner: { pid: 1, startIdentity: null, bootEpoch: null, instance: "fixture", release: "fixture" },
        since: initialTime - 1_000, deadlineAt: initialTime, executionDeadlineAt: initialTime,
      },
    };
    savePipelines([oldest, ...filler, ...peers]);
    const current = (id: string) => loadPipelines().find(row => row.id === id)!;
    const exec = h.ports.exec;
    h.ports.exec = (command, args, cwd, env, options) => {
      const row = waiters.find(waiter => waiter.worktreeDir === cwd);
      if (row && args[0] === "branch" && args[1] === "--show-current") return { code: 0, stdout: row.branch + "\n", stderr: "" };
      if (row && args[0] === "symbolic-ref") return { code: 0, stdout: `refs/heads/${row.branch}\n`, stderr: "" };
      return exec(command, args, cwd, env, options);
    };

    const trace: string[] = [];
    let passNumber = 0, unreadable = true, wakes = 0;
    const event = (description: string) => trace.push(`pass ${passNumber} ${description}`);
    const starts = new Map<string, number>();
    const selections: Array<{ preferred: readonly string[]; rows: string[] }> = [];
    const held = latch(), deferEntered = latch(), releaseDefer = latch();
    const acknowledgmentEntered = [latch(), latch()];
    const acknowledgments: Array<{ pass: number; retryAt: number; release: ReturnType<typeof latch>; completion: Promise<void> }> = [];
    const originalAcknowledge = SqliteStateCollection.prototype.acknowledgeExcludedProvisioning;
    const acknowledge = spyOn(SqliteStateCollection.prototype, "acknowledgeExcludedProvisioning").mockImplementation(function (this: SqliteStateCollection<unknown>, work, retryAt) {
      if (work.row_key !== provisioning.id) return originalAcknowledge.call(this, work, retryAt);
      event("hold provisioning acknowledgment");
      const release = latch();
      const completion = release.promise.then(() => originalAcknowledge.call(this, work, retryAt));
      acknowledgmentEntered[acknowledgments.length]?.resolve();
      acknowledgments.push({ pass: passNumber, retryAt, release, completion });
      return completion;
    });
    let ordinaryWrite: { entered: ReturnType<typeof latch>; release: ReturnType<typeof latch> } | undefined;
    const originalWindow = SqliteStateCollection.prototype.pipelineAttemptWindow;
    const window = spyOn(SqliteStateCollection.prototype, "pipelineAttemptWindow").mockImplementation(function (this: SqliteStateCollection<unknown>, id, after, limit) {
      if ((id === oldest.id && unreadable) || id === unrelated.id) {
        event(`refuse preflight ${id}`);
        throw new PipelineStoreError("attempt window temporarily unreadable");
      }
      return originalWindow.call(this, id, after, limit);
    });
    const originalVersion = SqliteStateCollection.prototype.pipelineControllerVersion;
    const version = spyOn(SqliteStateCollection.prototype, "pipelineControllerVersion").mockImplementation(function (this: SqliteStateCollection<unknown>, id) {
      if (!currentOperationLease() && pipelineControllerJobLanes().includes(id)
        && waiters.some(waiter => waiter.id === id) && !starts.has(id)) {
        starts.set(id, passNumber);
        event(`start settlement ${id}`);
      }
      return originalVersion.call(this, id);
    });
    const originalDefer = SqliteStateCollection.prototype.deferPipelineTick;
    const defer = spyOn(SqliteStateCollection.prototype, "deferPipelineTick").mockImplementation(async function (this: SqliteStateCollection<unknown>, work) {
      if (work.row_key === oldest.id && passNumber === 0) {
        event("hold oldest defer write");
        deferEntered.resolve();
        await releaseDefer.promise;
        event("release oldest defer write");
      }
      if (work.row_key === unrelated.id && ordinaryWrite) {
        event("hold unrelated defer write");
        ordinaryWrite.entered.resolve();
        await ordinaryWrite.release.promise;
        return;
      }
      return originalDefer.call(this, work);
    });
    const originalSelect = SqliteStateCollection.prototype.pipelineTickWork;
    const select = spyOn(SqliteStateCollection.prototype, "pipelineTickWork").mockImplementation(function (this: SqliteStateCollection<unknown>, now, excluded, limit, grants) {
      const work = originalSelect.call(this, now, excluded, limit, grants);
      const selection = { preferred: grants ?? [], rows: work.map(item => item.row_key) };
      selections.push(selection);
      event(`select ${JSON.stringify(selection)}`);
      return work;
    });
    const retry = holdCapacityReadRetry();
    const unregister = registerPipelineTick(async () => { wakes++; event("wake"); });
    const drain = async () => {
      await Promise.all(waiters.map(({ id }) => waitForPipelineControllerJob(id, "settlement")));
      await new Promise<void>(resolve => setImmediate(resolve));
    };
    const fireRetry = async () => {
      const before = wakes;
      event("fire read retry timer");
      retry.fire();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(wakes).toBe(before + 1);
    };
    let faultPass: ReturnType<typeof tickPipelinesController> | undefined;
    try {
      for (let i = 0; i < 3; i++)
        expect(startPipelineControllerJob(`slow-defer-slot-${i}`, () => held.promise, async () => "held")).toBe(true);
      faultPass = new OperationLease().run(() => tickPipelinesController([], h.ports));
      await until(deferEntered.promise);
      expect(selections[0]).toEqual({
        preferred: [oldest.id],
        rows: [oldest.id, ...filler.map(row => row.id), ...(peerTurn === "same pass" ? peers.map(row => row.id) : [])],
      });
      if (timer === "during defer") await fireRetry();
      expect(starts.size).toBe(0);
      releaseDefer.resolve();
      await faultPass;
      await drain();
      if (timer === "after defer") await fireRetry();
      expect(current(oldest.id)).toMatchObject({ stateDetail: oldest.stateDetail, cursor: oldest.cursor! });
      if (peerTurn === "same pass") expect(starts.get(peers[0]!.id)).toBe(0);

      unreadable = false;
      savePipelines([...waiters.map(({ id }) => current(id)), ...(stall ? [unrelated] : []), ...(holdProvisioningAck ? [provisioning] : [])]);
      if (holdProvisioningAck) {
        expect(startPipelineControllerJob(provisioning.id, () => held.promise, async () => "held", "provisioning")).toBe(true);
      }
      event("oldest readable; one free slot");
      if (stall) event("queue unrelated work");

      // One slot stays free at each pass boundary and the cohort is fixed.
      // After the one injected refusal and retry timer, each preferred turn
      // starts a remaining waiter or completes the yielded waiter's one
      // empty peer turn. At most count + 1 passes from this point (N = 4).
      const bound = count + 1;
      const beforeFirstTurn = wakes;
      let wakesAfterFirstTurn = wakes;
      for (passNumber = 1; passNumber <= bound && starts.size < count; passNumber++) {
        expect(controllerCapacityAvailable("spare-settlement-slot", "settlement") || waiters.some(({ id }) =>
          !starts.has(id) && controllerCapacityAvailable(id, "settlement"))).toBe(true);
        const lease = new OperationLease();
        const write = stall ? { entered: latch(), release: latch() } : undefined;
        ordinaryWrite = write;
        const tick = lease.run(() => tickPipelinesController([], h.ports));
        const outcome = tick.then(() => "complete", error => error);
        try {
          if (write) {
            const entered = await Promise.race([write.entered.promise.then(() => true), outcome.then(() => false)]);
            expect(entered).toBe(true);
            event("expire lease during unrelated write");
            lease.expire();
            expect(await outcome).toBeInstanceOf(OperationLeaseExpiredError);
          } else if (holdProvisioningAck) {
            await until(tick);
            await until(acknowledgmentEntered[0]!.promise);
          } else {
            await tick;
          }
        } finally {
          write?.release.resolve();
          if (holdProvisioningAck) lease.expire();
          await outcome;
          ordinaryWrite = undefined;
          await drain();
        }
        if (passNumber === 1) {
          wakesAfterFirstTurn = wakes;
          if (expireProvisioningAck) {
            expect(acknowledgments.map(ack => ack.pass)).toEqual([1]);
            expect(provisioningDeadlines.size).toBe(1);
            const [deadline] = provisioningDeadlines;
            advanceProvisioningTime(4_999);
            expect(provisioningDeadlines.has(deadline!)).toBe(true);
            event("expire provisioning acknowledgment");
            advanceProvisioningTime(1);
            await until(deadline!.canceled.promise);
          }
        }
      }

      for (const { id } of waiters) {
        expect(starts.get(id)).toBeDefined();
        expect(starts.get(id)!).toBeLessThanOrEqual(bound);
        expect(current(id).runs[0]!.attempts[0]!.state).toBe("passed");
      }
      if (expireProvisioningAck) {
        await until(acknowledgmentEntered[1]!.promise);
        expect(acknowledgments.map(ack => ack.pass)).toEqual([1, 2]);
        const [stale, retry] = acknowledgments;
        expect(provisioningDeadlines.size).toBe(1);
        const [retryDeadline] = provisioningDeadlines;
        const now = initialTime + elapsed;
        const excluded = [provisioning.id];
        const due = await selectExcludedProvisioning(now, excluded);
        expect(due?.row_key).toBe(provisioning.id);
        stale!.release.resolve();
        await expect(stale!.completion).rejects.toBeInstanceOf(OperationLeaseExpiredError);
        expect(await selectExcludedProvisioning(now, excluded)).toEqual(due);

        expect(retry!.retryAt).toBe(now + 5_000);
        retry!.release.resolve();
        await retry!.completion;
        await until(retryDeadline!.canceled.promise);
        expect(await selectExcludedProvisioning(retry!.retryAt - 1, excluded)).toBeNull();
        expect(await selectExcludedProvisioning(retry!.retryAt, excluded)).toEqual(due);
      } else if (holdProvisioningAck) {
        expect(acknowledgments.map(ack => ack.pass)).toEqual([1]);
        expect(provisioningDeadlines.size).toBe(1);
        expect(pipelineControllerJobLanes()).toContain(provisioning.id);
      }
      const order = [...starts.keys()];
      expect(order.filter(id => id !== oldest.id)).toEqual(peers.map(({ id }) => id));
      if (peers.length) expect(order[0]).toBe(peers[0]!.id);
      if (peerTurn === "next pass") expect(selections[1]?.preferred).toEqual([peers[0]!.id]);
      if (count === 1) {
        expect(selections[1]?.preferred).toEqual([]);
        expect(selections[1]?.rows).toEqual(stall ? [unrelated.id] : []);
        expect(wakesAfterFirstTurn).toBeGreaterThan(beforeFirstTurn);
        expect(selections[2]?.preferred).toEqual([oldest.id]);
        expect(starts.get(oldest.id)).toBe(2);
      }
    } catch (error) {
      console.error("Capacity retry replay", { count, peerTurn, timer, barrier, trace });
      throw error;
    } finally {
      releaseDefer.resolve();
      for (const acknowledgment of acknowledgments) acknowledgment.release.resolve();
      try { await faultPass; }
      finally {
        unregister();
        retry.dispose();
        await settleProvisioningJobsForTests();
        await Promise.allSettled(acknowledgments.map(ack => ack.completion));
        acknowledge.mockRestore(); select.mockRestore(); defer.mockRestore(); window.mockRestore(); version.mockRestore();
        for (const { id } of waiters) forgetControllerCapacityWait(id, "settlement");
        held.resolve();
        await settlePipelineControllerJobs();
      }
    }
  }), 20_000);

test("a sole settlement waiter commits once after its initial job version read fails", () =>
  withControllerAuditState(async () => {
    const { h, lane } = await committing();
    const since = "2026-10-29T08:00:00.000Z";
    const waiter = settlementWaiter(lane, "initial-version-waiter", since);
    h.ports.now = () => "2026-10-29T08:01:00.000Z";
    savePipelines([waiter]);
    const git = publishHarness(h);
    const current = () => loadPipelines().find(row => row.id === waiter.id)!;
    const release = latch(), held = latch();
    let failedReads = 0, wakes = 0;
    const originalVersion = SqliteStateCollection.prototype.pipelineControllerVersion;
    const version = spyOn(SqliteStateCollection.prototype, "pipelineControllerVersion").mockImplementation(function (this: SqliteStateCollection<unknown>, id) {
      if (id === waiter.id && failedReads === 0 && pipelineControllerJobLanes().includes(id)) {
        failedReads++;
        throw new PipelineStoreError("initial job version temporarily unreadable");
      }
      return originalVersion.call(this, id);
    });
    const retry = holdCapacityReadRetry();
    const unregister = registerPipelineTick(async () => { wakes++; });
    const pass = async () => {
      await tickPipelinesController([], h.ports);
      await waitForPipelineControllerJob(waiter.id, "settlement");
      await new Promise<void>(resolve => setImmediate(resolve));
    };
    try {
      for (let i = 0; i < 4; i++)
        expect(startPipelineControllerJob(`initial-version-slot-${i}`, () => (i === 0 ? release : held).promise, async () => "held")).toBe(true);
      waitForControllerCapacity(waiter.id, "settlement", since);
      release.resolve();
      await waitForPipelineControllerJob("initial-version-slot-0", "settlement");
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(wakes).toBe(1);
      await pass();
      expect(failedReads).toBe(1);
      expect(git.order).toEqual([]);
      expect(current()).toMatchObject({ stateDetail: waiter.stateDetail, cursor: waiter.cursor! });
      expect(wakes).toBe(1);

      retry.fire();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(wakes).toBe(2);
      await pass();
      await pass();
      expect(current().lastPassedCommit).toBe(git.passedSha);
      expect(current().runs[0]!.attempts[0]!.state).toBe("passed");
      expect(git.order).toEqual(["commit"]);
    } finally {
      unregister();
      retry.dispose();
      version.mockRestore();
      forgetControllerCapacityWait(waiter.id, "settlement");
      release.resolve();
      held.resolve();
      await settlePipelineControllerJobs();
    }
  }), 20_000);

test("a fresh controller reserves the only free slot for the oldest persisted waiter", async () => {
  await withControllerAuditState(async () => {
    const { lane } = await committing();
    const [younger, older] = ["younger", "older"].map((id, i) => ({
      ...structuredClone(lane), id, ...pipelineIdentity(id, lane.task, lane.repoDir),
      delivery: undefined,
      stateDetail: `passed-stage handoff waiting for the settlement pool since 2026-10-29T08:00:0${1 - i}.000Z`,
    }));
    savePipelines([younger!, older!]);
    const source = `
      import { controllerCapacityAvailable, settlePipelineControllerJobs, startPipelineControllerJob } from "./src/lib/pipelines/controllerJobs.ts";
      import { registerPipelineTick } from "./src/lib/pipelines/controllerSignal.ts";
      import { tickPipelinesController } from "./src/lib/pipelines/controllerPass.ts";
      import { SqliteStateCollection, StateSnapshotChangedError } from "./src/lib/state/sqliteStateStore.ts";
      registerPipelineTick(async () => {});
      let release;
      const held = new Promise(resolve => { release = resolve; });
      for (let i = 0; i < 3; i++) {
        if (!startPipelineControllerJob("held-" + i, () => held, async () => "unchanged")) throw new Error("could not fill slots");
      }
      let result;
      const original = SqliteStateCollection.prototype.pipelineTickWork;
      SqliteStateCollection.prototype.pipelineTickWork = function(now, excluded, limit, preferred) {
        const work = original.call(this, now, excluded, limit, preferred);
        result = { first: work[0]?.row_key, preferred,
          olderSlot: controllerCapacityAvailable("older", "settlement"),
          youngerSlot: controllerCapacityAvailable("younger", "settlement") };
        // Inspect admission before any Git work runs in this child.
        throw new StateSnapshotChangedError();
      };
      try { await tickPipelinesController([]); }
      finally { release(); await settlePipelineControllerJobs(); }
      console.log(JSON.stringify(result));
    `;
    const child = Bun.spawnSync([process.execPath, "-e", source], {
      env: { ...process.env, LLV_QUIET_DIAGNOSTICS: "1", LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 10_000,
    });
    expect({ exit: child.exitCode, stderr: child.stderr.toString() }).toEqual({ exit: 0, stderr: "" });
    expect(JSON.parse(child.stdout.toString())).toEqual({
      first: "older", preferred: ["older"], olderSlot: true, youngerSlot: false,
    });
  });
});

test("observing an unchanged external job does not request another immediate tick", async () => {
  await settlePipelineControllerJobs();
  await new Promise(resolve => setImmediate(resolve));
  takePipelineControllerJobChanges();
  let wakes = 0, version = "one";
  const unregister = registerPipelineTick(async () => { wakes++; });
  try {
    startPipelineControllerJob("observed-job", async () => ({ ok: true, remote: "unreachable" }), async () => version);
    await settlePipelineControllerJobs();
    expect(wakes).toBe(0);
    expect(takePipelineControllerJobChanges()).toBe(false);
    startPipelineControllerJob("changed-job", async () => { version = "two"; }, async () => version);
    await settlePipelineControllerJobs();
    expect(wakes).toBe(1);
    expect(takePipelineControllerJobChanges()).toBe(true);
  } finally { unregister(); }
});

test("the real controller returns while a 20 second fenced Git job remains pending, without a second writer", async () => {
  const { h, lane } = await committing();
  const entered = latch(), release = latch();
  const exec = h.ports.exec;
  let executions = 0;
  h.ports.exec = async (command, args, cwd, env, options) => {
    if (options?.inheritFd !== undefined && executions++ === 0) { entered.resolve(); await release.promise; }
    return exec(command, args, cwd, env, options);
  };
  const heartbeats: FlowPipelineControllerHeartbeat[] = [];
  const controller = new FlowPipelineController({
    tickPipelines: files => tickPipelinesController(files, h.ports),
    now: () => 0, scan: async () => ({ files: [], complete: false }), publishHeartbeat: value => heartbeats.push(value), log: () => {},
  }, { maxPasses: 1 });
  const started = performance.now();
  try {
    await until(controller.tick(), 10_000);
    await until(entered.promise);
    expect(performance.now() - started).toBeLessThan(15_000);
    expect(pipelineControllerJobLanes()).toEqual([lane.id]);
    await until(controller.poll());
    expect(heartbeats.filter(row => row.phase === "pipelines").map(row => row.state)).toEqual(["running", "completed", "running", "completed"]);
    expect(executions).toBe(1);
    await new Promise(resolve => setTimeout(resolve, 20_000));
    expect(pipelineControllerJobLanes()).toEqual([lane.id]);
    expect(loadPipelines()[0]!.cursor!.state).toBe("committing");
    const db = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"), { readonly: true });
    try { expect(db.query("SELECT count(*) AS n FROM state_leases").get()).toEqual({ n: 0 }); }
    finally { db.close(); }
  } finally { release.resolve(); await settlePipelineControllerJobs(); }
  expect(pipelineControllerJobLanes()).toEqual([]);
}, 60_000);

test.each(["branch", "repository", "claim", "release", "remove", "archive", "progress", "raw-owner", "raw-peer"] as const)("a %s change retains stage-job authority fences with a colliding peer", async change => {
  const { h, lane } = await committing();
  const peer = structuredClone(lane);
  peer.id = "controller-peer";
  Object.assign(peer, pipelineIdentity(peer.id, peer.task, peer.repoDir));
  peer.state = "closed"; peer.closedAt = h.ports.now(); peer.cursor = null;
  peer.delivery = {
    target: lane.delivery?.target ?? { repository: "fixture-repo", remote: "origin", branch: `refs/heads/${lane.branch}` },
    disposition: "comparison", publish: "disabled", active: false, ownerId: lane.id, epoch: lane.delivery?.epoch ?? 1, journal: [],
  };
  peer.publication = "internal"; peer.runs = peer.runs.map(run => ({ ...run, attempts: [] }));
  if (change === "release") { peer.state = "paused"; peer.closedAt = null; }
  savePipelines([lane, peer]);
  const entered = latch(), release = latch();
  let signal: AbortSignal | undefined, held = false;
  const exec = h.ports.exec;
  h.ports.exec = async (command, args, cwd, env, options) => {
    if (!held && options?.inheritFd !== undefined) { held = true; signal = options.signal; entered.resolve(); await release.promise; }
    return exec(command, args, cwd, env, options);
  };
  try {
    await until(tickPipelinesController([], h.ports));
    await until(entered.promise);
    const rows = loadPipelines(), updated = rows.find(row => row.id === peer.id)!;
    if (change === "branch") { updated.task += " changed"; Object.assign(updated, pipelineIdentity(updated.id, updated.task, updated.repoDir)); }
    if (change === "repository") { updated.repoDir += "/changed"; Object.assign(updated, pipelineIdentity(updated.id, updated.task, updated.repoDir)); }
    if (change === "claim") { updated.state = "paused"; updated.closedAt = null; }
    if (change === "release") { updated.state = "closed"; updated.closedAt = h.ports.now(); }
    if (change === "progress") updated.stateDetail = "peer progress";
    savePipelines(change === "remove" ? rows.filter(row => row.id !== peer.id) : rows);
    if (change === "raw-owner" || change === "raw-peer") {
      const db = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"));
      try {
        const row = change === "raw-owner" ? rows.find(row => row.id === lane.id)! : updated;
        if (change === "raw-owner") row.stateDetail = "concurrent raw edit";
        else { row.task += " raw branch"; Object.assign(row, pipelineIdentity(row.id, row.task, row.repoDir)); }
        // Keep the collection and row revision unchanged, as an older SQL writer can.
        db.query("UPDATE state_rows SET value_json=? WHERE collection='pipelines' AND row_key=?").run(JSON.stringify(row), row.id);
      } finally { db.close(); }
    }
    if (change === "archive") expect(await archiveSettledPipelines(Date.parse(h.ports.now()) + 4 * 24 * 60 * 60 * 1000)).toBe(1);
    await new Promise(resolve => setTimeout(resolve, 120));
    expect(signal?.aborted).toBe(change !== "progress");
    await until(tickPipelinesController([], h.ports));
    expect(pipelineControllerJobLanes()).toContain(lane.id);
  } finally { release.resolve(); await settlePipelineControllerJobs(); }
});

test("a long commit hook is owned beyond phase completion and keeps its inherited lock descriptor", async () => {
  const { h, lane } = await committing();
  const publication = publishHarness(h);
  const entered = latch(), release = latch();
  const exec = h.ports.exec;
  let inherited = false;
  h.ports.exec = async (command, args, cwd, env, options) => {
    if (args[0] === "commit") { inherited = options?.inheritFd !== undefined; entered.resolve(); await release.promise; }
    return exec(command, args, cwd, env, options);
  };
  try {
    await until(tickPipelinesController([], h.ports));
    await until(entered.promise);
    expect(pipelineControllerJobLanes()).toEqual([lane.id]);
    await until(tickPipelinesController([], h.ports));
    expect(publication.order).toEqual([]);
    expect(inherited).toBe(true);
  } finally { release.resolve(); await settlePipelineControllerJobs(); }
  expect(publication.order.filter(value => value === "commit")).toHaveLength(1);
});

test.each(["refused", "interrupted", "uncertain"] as const)("a %s publication job retains its accepted head and original outcome custody", async outcome => {
  const { h, lane } = await committing("remote-branch");
  const publication = publishHarness(h, { pushFails: outcome === "refused" });
  const exec = h.ports.exec;
  let pushes = 0;
  h.ports.exec = async (command, args, cwd, env, options) => {
    if (args[0] === "push") {
      pushes++;
      if (outcome === "interrupted") return { code: null, stdout: "", stderr: "command cancelled" };
      if (outcome === "uncertain") { await exec(command, args, cwd, env, options); throw new Error("lost push reply"); }
    }
    return exec(command, args, cwd, env, options);
  };
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    await tickPipelinesController([], h.ports); await settlePipelineControllerJobs();
    const recorded = loadPipelines()[0]!;
    expect(recorded.lastPassedCommit).toBe(publication.passedSha);
    expect(pushes).toBe(1);
    expect(recorded.runs[0]!.attempts[0]!.launchId).toBe(lane.runs[0]!.attempts[0]!.launchId);
    expect(recorded.delivery!.operation!.sha).toBe(publication.passedSha);
    if (outcome === "refused") {
      await tickPipelinesController([], h.ports); await settlePipelineControllerJobs();
      expect(loadPipelines()[0]!.state).toBe("needs_decision");
      expect(loadPipelines()[0]!.stateDetail).toContain("shallow update not allowed");
    } else {
      const operation = recorded.delivery!.operation!.id;
      publication.setRemoteReadFails(true);
      await tickPipelinesController([], h.ports); await settlePipelineControllerJobs();
      expect(loadPipelines()[0]!.delivery!.operation!.id).toBe(operation);
      expect(pushes).toBe(1);
      expect(loadPipelines()[0]!.publishedCommit ?? null).toBeNull();
      if (outcome === "uncertain") {
        publication.setRemoteReadFails(false);
        await tickPipelinesController([], h.ports); await settlePipelineControllerJobs();
        expect(pushes).toBe(1);
        expect(loadPipelines()[0]!.delivery!.operation!.result).toMatchObject({ ok: true, remote: "published" });
      }
    }
  } finally { errors.mockRestore(); await settlePipelineControllerJobs(); }
});

test("the fair queue bounds many dirty lanes, retains peer writes across acknowledgment and survives recreation", async () => {
  const { h, lane } = await committing();
  lane.state = "paused";
  const rows = Array.from({ length: 20 }, (_, n) => {
    const row = structuredClone(lane); row.id = `queued-${n}`;
    Object.assign(row, pipelineIdentity(row.id, row.task, row.repoDir)); row.delivery = undefined; row.publication = "internal"; return row;
  });
  savePipelines(rows);
  const first = await selectPipelineControllerWork(0, []);
  expect(first).toHaveLength(4);
  const db = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"));
  try {
    db.query("UPDATE state_rows SET value_json=json_set(value_json,'$.stateDetail','peer update') WHERE collection='pipelines' AND row_key=?").run(first[0]!.row_key);
    await acknowledgePipelineControllerWork(first[0]!, 16, 1_000);
    expect(db.query<{ dirty: number }, [string]>("SELECT dirty FROM pipeline_tick_work WHERE row_key=?").get(first[0]!.row_key)!.dirty).toBe(1);
    const observed = new Set<string>();
    for (let n = 0; n < 12; n++) {
      const work = await selectPipelineControllerWork(0, []);
      expect(work.length).toBeLessThanOrEqual(4);
      for (const item of work) { observed.add(item.row_key); await acknowledgePipelineControllerWork(item, 0, 1_000); }
    }
    expect(observed.size).toBe(20);
    const due = await selectPipelineControllerWork(1_001, []);
    expect(due.length).toBeGreaterThan(0);
    expect(due.length).toBeLessThanOrEqual(4);
  } finally { db.close(); }
});

test("bounded controller phases finish dirty parked and closed obligations in the full engine's per-lane order", async () => {
  const { h, lane } = await committing();
  const now = h.ports.now(); h.ports.now = () => now;
  const rows = Array.from({ length: 20 }, (_, index) => {
    const row = structuredClone(lane); row.id = `obligation-${index}`;
    Object.assign(row, pipelineIdentity(row.id, row.task, row.repoDir));
    row.state = index % 2 ? "paused" : "closed";
    row.closedAt = row.state === "closed" ? now : null;
    row.cursor = null;
    row.runs = row.runs.map(run => ({ ...run, attempts: [] }));
    row.delivery = undefined; row.publication = "internal";
    row.unconfirmedHosts = [{ stageId: "build", attempt: 1, conversationId: row.id, agentPath: null, paneId: row.id,
      operationId: null, detail: "host disappearance is pending", at: now }];
    return row;
  });
  const operations: string[] = [];
  h.ports.stageHostResident = async target => { operations.push(`resident:${target.conversationId}`); return false; };
  h.ports.paneAgentAlive = async pane => { operations.push(`pane:${pane}`); return false; };
  savePipelines(rows);
  await tickPipelines([], h.ports);
  const expected = loadPipelines(), expectedOperations = operations.splice(0);
  savePipelines(rows);
  for (let phase = 0; phase < 20 && operations.length < expectedOperations.length; phase++) {
    const before = operations.length;
    await tickPipelinesController([], h.ports);
    expect(operations.length - before).toBeLessThanOrEqual(8);
  }
  expect(loadPipelines()).toEqual(expected);
  expect([...operations].sort()).toEqual([...expectedOperations].sort());
  // Fairness can interleave lanes. Each lane retains its own effect order.
  for (const row of rows) expect(operations.filter(operation => operation.endsWith(`:${row.id}`)))
    .toEqual(expectedOperations.filter(operation => operation.endsWith(`:${row.id}`)));
});

test("selectors share immutable candidates across kinds by revision and detach mutations", async () => {
  const { lane } = await committing();
  const first = await selectControllerPipelines("hosts"), second = await selectControllerPipelines("hosts");
  expect(first[0]).toBe(second[0]);
  expect((await selectControllerPipelines("running"))[0]).toBe(first[0]);
  expect(Object.isFrozen(first[0]!.runs[0]!.attempts[0])).toBe(true);
  await withPipelineMutation(async (rows, persist) => { rows[0]!.stateDetail = "changed"; await persist([rows[0]!]); });
  expect(first[0]!.stateDetail).not.toBe("changed");
  const third = await selectControllerPipelines("hosts");
  expect(third[0]).not.toBe(first[0]);
  expect(third[0]!.id).toBe(lane.id);
  expect(third[0]!.stateDetail).toBe("changed");
  await withPipelineMutation(async (rows, persist) => { rows[0]!.pendingReviewFlowCleanup = ["retained-flow"]; await persist([rows[0]!]); });
  const cleanup = await selectControllerPipelines("cleanup");
  cleanup[0]!.pendingReviewFlowCleanup!.push("discarded-edit");
  expect((await selectControllerPipelines("cleanup"))[0]!.pendingReviewFlowCleanup).toEqual(["retained-flow"]);
});

test.each(["alias", "unknown-common-directory"] as const)("the controller preserves full-engine decisions and command ordering for a %s branch claim", async shape => {
  const { h, lane } = await committing();
  const peer = structuredClone(lane);
  peer.id = "branch-owner";
  peer.repoDir = path.join(lane.repoDir, "alias");
  Object.assign(peer, pipelineIdentity(peer.id, peer.task, peer.repoDir));
  peer.state = "paused";
  peer.cursor = null;
  peer.runs = peer.runs.map(run => ({ ...run, attempts: [] }));
  peer.delivery = undefined;
  peer.publication = "internal";
  const now = h.ports.now(); h.ports.now = () => now;
  const execute = h.ports.exec;
  const commands: string[] = [];
  h.ports.exec = async (command, args, cwd, env, options) => {
    commands.push(JSON.stringify([command, args, cwd]));
    if (args[0] === "branch" && args[1] === "--show-current") return { code: 0, stdout: `${peer.branch}\n`, stderr: "" };
    if (args.includes("--git-common-dir")) return shape === "unknown-common-directory" && cwd !== lane.worktreeDir && cwd !== lane.repoDir
      ? { code: 1, stdout: "", stderr: "common directory unavailable" }
      : { code: 0, stdout: "/fixture/shared.git\n", stderr: "" };
    return execute(command, args, cwd, env, options);
  };
  savePipelines([lane, peer]);
  await tickPipelines([], h.ports);
  const expected = loadPipelines(), expectedCommands = commands.splice(0);
  expect(expected[0]!.stateDetail).toContain("another pipeline owns the stage branch");
  savePipelines([lane, peer]);
  await tickPipelinesController([], h.ports);
  await settlePipelineControllerJobs();
  expect(loadPipelines()).toEqual(expected);
  expect(commands).toEqual(expectedCommands);
});

test.each([0, 1000])("the internal phase never builds a full returned snapshot with %s settled peers", async history => {
  const { h, lane } = await committing();
  lane.state = "paused";
  const peers = Array.from({ length: history }, (_, n) => {
    const peer = structuredClone(lane); peer.id = `settled-${n}`;
    Object.assign(peer, pipelineIdentity(peer.id, peer.task, peer.repoDir));
    peer.state = "closed"; peer.closedAt = h.ports.now(); peer.cursor = null; peer.runs = peer.runs.map(run => ({ ...run, attempts: Array.from({ length: 8 }, (_, index) => ({ ...structuredClone(run.attempts[0]!), n: index + 1,
      accounting: { ...run.attempts[0]!.accounting!, repeatReason: index ? "unknown" as const : null },
      state: "failed", launchId: null, verdict: { status: "fail" }, completedAt: peer.closedAt, output: "retained evidence ".repeat(256) })) })); peer.delivery = undefined; peer.publication = "internal";
    peer.terminalReap = { rounds: 1, stopped: 0, lastAt: peer.closedAt!, settledAt: peer.closedAt!,
      settledAttempts: peer.runs.flatMap(run => run.attempts.map(attempt => `${run.stageId}:${attempt.n}`)) };
    return peer;
  });
  savePipelines([lane, ...peers]);
  const snapshots = spyOn(SqliteStateCollection.prototype, "snapshotAsync");
  try {
    await tickPipelinesController([], h.ports);
    expect(snapshots.mock.calls).toHaveLength(0);
    expect(await selectPipelineControllerWork(0, [])).toHaveLength(1);
    if (process.env.LLV_CONTROLLER_SCALE_EVIDENCE) {
      const samples = [];
      for (let sample = 0; sample < 3; sample++) for (const mode of ["legacy", "candidate"] as const) {
        performanceSpans.clear();
        const io = () => {
          const fields = fs.readFileSync(`/proc/self/task/${process.pid}/stat`, "utf8").split(") ")[1]!.split(" ");
          const reads = fs.readFileSync(`/proc/self/task/${process.pid}/io`, "utf8");
          return { ticks: Number(fields[11]) + Number(fields[12]), rchar: Number(reads.match(/^rchar: (\d+)/m)![1]) };
        };
        const before = io(), started = performance.now();
        let lastTimer = started, maxTimerGapMs = 0;
        const timer = setInterval(() => {
          const now = performance.now(); maxTimerGapMs = Math.max(maxTimerGapMs, now - lastTimer - 10); lastTimer = now;
        }, 10);
        let wallMs: number;
        try {
          if (mode === "legacy") await tickPipelines([], h.ports); else await tickPipelinesController([], h.ports);
          wallMs = performance.now() - started;
          await new Promise(resolve => setTimeout(resolve, 20));
        } finally { clearInterval(timer); }
        const after = io(), mainThreadTicks = after.ticks - before.ticks;
        const spans = performanceSpans.snapshot().records.filter(row => row.kind === "sync");
        samples.push({ sample, mode, wallMs, mainThreadTicks, rchar: after.rchar - before.rchar, maxTimerGapMs,
          copiedRows: spans.filter(row => performanceSites[row.site] === "pipeline.copy").reduce((sum, row) => sum + row.rows, 0),
          maxSliceMs: Math.max(0, ...spans.map(row => row.maxMs)) });
      }
      fs.appendFileSync(process.env.LLV_CONTROLLER_SCALE_EVIDENCE, JSON.stringify({ retainedPeers: history, attemptsPerPeer: 8, samples }) + "\n");
    }
  } finally { snapshots.mockRestore(); await settlePipelineControllerJobs(); }
}, 20_000);

test("a paused lane rotates a bounded historical-attempt window and preserves its current attempt", async () => {
  const { h, lane } = await committing();
  lane.state = "paused";
  const current = lane.runs[0]!.attempts[0]!;
  current.state = "running"; current.verdict = null; current.n = 34;
  current.accounting!.repeatReason = "unknown";
  const history = Array.from({ length: 33 }, (_, index) => ({ ...structuredClone(current), n: index + 1, historical: true,
    accounting: { ...current.accounting!, repeatReason: index ? "unknown" as const : null },
    conversationId: `historical-${index}`, agentPath: `/codex/history-${index}.jsonl`, launchId: null, paneId: null }));
  lane.runs[0]!.attempts = [...history, current];
  savePipelines([lane]);
  const observed = new Set<string>();
  let reads: string[] = [];
  h.ports.durableTurnEvidence = async (_engine, pathname) => { reads.push(pathname); observed.add(pathname); return null; };
  for (let round = 0; round < 3; round++) {
    reads = [];
    await tickPipelinesController([], h.ports);
    expect(reads.length).toBeLessThanOrEqual(16);
    expect(loadPipelines()[0]!.state).toBe("paused");
  }
  expect(observed.size).toBe(33);
  expect(loadPipelines()[0]!.runs[0]!.attempts.at(-1)!.n).toBe(34);
});

test("a parked lane with more than sixteen attempts rests after its last window and keeps an earlier window's deadline", async () => {
  const { h, lane } = await committing();
  const now = h.ports.now(), at = Date.parse(now);
  h.ports.now = () => now;
  lane.state = "paused";
  const current = lane.runs[0]!.attempts[0]!;
  Object.assign(current, { state: "running", verdict: null, n: 34 });
  current.accounting!.repeatReason = "unknown";
  const history = Array.from({ length: 33 }, (_, index) => ({ ...structuredClone(current), n: index + 1, historical: true,
    accounting: { ...current.accounting!, repeatReason: index ? "unknown" as const : null },
    conversationId: `historical-${index}`, agentPath: `/codex/history-${index}.jsonl`, launchId: null, paneId: null }));
  lane.runs[0]!.attempts = [...history, current];
  const observed = new Set<string>();
  h.ports.durableTurnEvidence = async (_engine, pathname) => { observed.add(pathname); return null; };
  const selected = async (time: number) => (await selectPipelineControllerWork(time, [])).map(row => row.row_key);
  const passesUntilRest = async () => {
    observed.clear();
    let passes = 0;
    while ((await selected(at)).length) {
      expect(++passes).toBeLessThanOrEqual(3);
      await tickPipelinesController([], h.ports);
    }
    expect(observed.size).toBe(33);
    return passes;
  };
  savePipelines([lane]);
  expect(await passesUntilRest()).toBe(3);
  expect(await selected(at + PARKED_BACKSTOP_MS - 1)).toEqual([]);
  expect(await selected(at + PARKED_BACKSTOP_MS)).toEqual([lane.id]);
  // A write starts the set again. Only the first window holds the deadline.
  const changed = loadPipelines();
  changed[0]!.runs[0]!.attempts[2]!.memoryWait = { startedAt: now, rounds: 1, retryAfter: new Date(at + 20_000).toISOString() };
  savePipelines(changed);
  expect(await passesUntilRest()).toBe(3);
  expect(await selected(at + 19_999)).toEqual([]);
  expect(await selected(at + 20_000)).toEqual([lane.id]);
});

test("a large completed lane reaps at most sixteen hosts per phase and reaches the old engine's result", async () => {
  const { h, lane } = await committing();
  const fixedNow = h.ports.now(); h.ports.now = () => fixedNow;
  lane.state = "completed"; lane.cursor = null;
  const original = lane.runs[0]!.attempts[0]!;
  lane.runs[0]!.attempts = Array.from({ length: 65 }, (_, index) => ({ ...structuredClone(original), n: index + 1,
    accounting: { ...original.accounting!, repeatReason: index ? "unknown" as const : null },
    state: "passed", completedAt: h.ports.now(), conversationId: `finished-${index}`, agentPath: `/codex/finished-${index}.jsonl`,
    paneId: null, launchId: null }));
  let probes = 0;
  h.ports.stageHostResident = async () => { probes++; return false; };
  savePipelines([lane]);
  await tickPipelines([], h.ports);
  const expected = loadPipelines()[0]!;
  savePipelines([lane]);
  for (let round = 0; round < 5; round++) {
    probes = 0;
    await tickPipelinesController([], h.ports);
    expect(probes).toBeLessThanOrEqual(16);
  }
  expect(loadPipelines()[0]).toEqual(expected);
  expect(await selectPipelineControllerWork(0, [])).toEqual([]);
});

test("a peer-held SQLite writer yields while a schedule acknowledgment waits", async () => {
  const { h } = await committing();
  const [item] = await selectPipelineControllerWork(0, []);
  const db = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"));
  db.exec("BEGIN IMMEDIATE");
  let timers = 0, finished = false;
  const timer = setInterval(() => { timers++; }, 2);
  const waiting = acknowledgePipelineControllerWork(item!, 0, Date.parse(h.ports.now()) + 30_000).then(() => { finished = true; });
  const failures: unknown[] = [];
  void waiting.catch(error => failures.push(error));
  try {
    // WAL reads must keep answering while the peer owns the writer. The
    // acknowledgment waits asynchronously under the same contention.
    expect((await findControllerPipeline(item!.row_key))?.id).toBe(item!.row_key);
    expect(await controllerPipelineVersion(item!.row_key)).toContain(":");
    expect(await selectPipelineControllerWork(0, [])).toHaveLength(1);
    expect(await pipelineControllerReady(0, [])).toBe(true);
    expect((await controllerAttemptWindow(item!.row_key, -1, "build")).window).toHaveLength(1);
    expect(await controllerOtherTerminalHosts(item!.row_key, [])).toBe(true);
    expect(await controllerHostHasLiveWork({ stageId: "build", attempt: 1, conversationId: null, agentPath: null, paneId: "missing" })).toBe(false);
    expect(await controllerFlowAttached("missing")).toBe(false);
    expect(await withControllerPipelineScope([item!.row_key],() => controllerUnclaimedPublications())).toEqual([]);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(timers).toBeGreaterThan(3);
    expect(finished).toBe(false);
  } finally { db.exec("COMMIT"); clearInterval(timer); await waiting; db.close(); }
  expect(failures).toEqual([]);
});

test("a bounded reconciliation preserves another lane's CPU ticket and FIFO age", async () => {
  // The gate gives each test file an explicit lock directory. This test is
  // about the queue an isolated instance keeps in its own state directory.
  const lockDirectory = process.env.LLV_GATE_LOCK_DIR;
  delete process.env.LLV_GATE_LOCK_DIR;
  try { await peerTicketSurvivesBoundedReconcile(); }
  finally { if (lockDirectory !== undefined) process.env.LLV_GATE_LOCK_DIR = lockDirectory; }
});

async function peerTicketSurvivesBoundedReconcile() {
  const { lane } = await committing();
  const file = instanceCpuAdmissionFile();
  expect(file.startsWith(`${path.dirname(process.env.XDG_CONFIG_HOME!)}${path.sep}`)).toBe(true);
  const queue = instanceCpuAdmissionQueue();
  const prefix = `stage:${crypto.createHash("sha256").update(stateDir()).digest("hex")}:`;
  const peer = `${prefix}unselected-peer:build:1`;
  queue.check(peer, false);
  const db = new Database(file, { readonly: true });
  try {
    const before = db.query("SELECT seq,since FROM tickets WHERE key=?").get(peer);
    const ports = defaultPipelinePorts();
    await withControllerPipelineScope([lane.id], async () => { await ports.cpuAdmissionReconcile?.(ports); });
    expect(db.query("SELECT seq,since FROM tickets WHERE key=?").get(peer)).toEqual(before);
    expect(before).not.toBeNull();
  } finally { db.close(); queue.cancel(peer); }
}

test("a Viewer restart during a real push retains child custody and reconciles its outcome without another push",
  () => auditPushRestart(false), 50_000);

test("a Viewer fixture stopped before push readiness drains Git and its hook", () => auditPushRestart(true), 30_000);

async function auditPushRestart(abandonBeforeReady: boolean) {
  const box = await realWorktreeLane("controller-job-restart", BUILD_ONLY, "remote-branch");
  const lane = loadPipelines()[0]!;
  lane.cursor!.state = "committing";
  Object.assign(lane.runs[0]!.attempts[0]!, { state: "committing", verdict: { status: "pass" } });
  savePipelines([lane]);
  fs.writeFileSync(path.join(box.worktree, "change.txt"), "accepted stage work\n");
  const hooks = path.join(box.root, "hooks"); fs.mkdirSync(hooks);
  const hold = path.join(box.root, "push-hold"), release = path.join(box.root, "push-release");
  const entered = path.join(box.root, "push-entered"), started = path.join(box.root, "push-started");
  const count = path.join(box.root, "push-count");
  // Arguments are passed as Git configuration, so the hook needs no embedded path.
  fs.writeFileSync(path.join(hooks, "pre-push"), `#!/bin/sh
test_root=$(git config fixture.root) || exit 1
printf '%s %s\\n' "$PPID" "$$" >> "$test_root/push-count" || exit 1
touch "$test_root/push-started" || exit 1
${abandonBeforeReady ? "" : 'touch "$test_root/push-entered" || exit 1'}
# Removing the fixture also ends the hold. Only an explicit release permits a push.
while [ -e "$test_root/push-hold" ]; do sleep 0.02; done
test -e "$test_root/push-release"
`, { mode: 0o700 });
  await box.git(box.worktree, "config", "core.hooksPath", hooks);
  await box.git(box.worktree, "config", "fixture.root", box.root);
  fs.writeFileSync(hold, "");
  type RecoveryChild = {
    child: ReturnType<typeof spawn>;
    closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
    output: () => string;
  };
  const children: RecoveryChild[] = [];
  const start = (): RecoveryChild => {
    const env: NodeJS.ProcessEnv = { ...process.env, LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1" };
    for (const key of Object.keys(env)) if (/^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/.test(key)) delete env[key];
    const child = ownFixtureTree(spawn(process.execPath, [path.resolve("src/lib/pipelines/fixtures/controllerJobResume.ts")], {
      cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"],
    }));
    let output = "";
    child.stdout!.on("data", chunk => { output += chunk; }); child.stderr!.on("data", chunk => { output += chunk; });
    child.on("error", error => { output += error.message; });
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    const run = { child, closed, output: () => output };
    children.push(run);
    return run;
  };
  const waitFor = async (ready: () => boolean, timeoutMs: number, message: () => string) => {
    const deadline = performance.now() + timeoutMs;
    while (!ready()) {
      if (performance.now() >= deadline) throw new Error(message());
      await Bun.sleep(20);
    }
  };
  const expectExit = async (run: RecoveryChild, code: number | null, signal: NodeJS.Signals | null = null) => {
    await until(run.closed, 10_000);
    const result = await run.closed;
    if (result.code !== code || result.signal !== signal) {
      throw new Error(`unexpected recovery child exit ${result.code ?? result.signal}: ${run.output()}`);
    }
  };
  const pushProcesses: ProcessIdentity[] = [];
  const pushExited = () => pushProcesses.every(process => !processIdentityMayRun(process));
  const waitForPushExit = () => waitFor(pushExited, 5_000, () => "fixture push and hook did not exit");
  const cleanupErrors: unknown[] = [];
  const cleanup = async (action: () => unknown | Promise<unknown>) => {
    try { await action(); } catch (error) { cleanupErrors.push(error); }
  };
  let testError: { cause: unknown } | undefined;
  try {
    const first = start();
    await waitFor(() => fs.existsSync(started) || first.child.exitCode !== null || first.child.signalCode !== null, 15_000,
      () => `push hook was not reached: ${first.output()}; ${loadPipelines()[0]?.stateDetail}`);
    expect(fs.existsSync(started)).toBe(true);
    const [gitPid, hookPid] = fs.readFileSync(count, "utf8").trim().split(/\s+/).map(Number);
    const git = captureProcessIdentity(gitPid!);
    const hook = captureProcessIdentity(hookPid!);
    expect(git.startIdentity).toBeTruthy();
    expect(hook.startIdentity).toBeTruthy();
    expect(procBackend.readPpid(git.pid)).toBe(first.child.pid!);
    expect(procBackend.readPpid(hook.pid)).toBe(git.pid);
    pushProcesses.push(git, hook);
    if (abandonBeforeReady) {
      expect(fs.existsSync(entered)).toBe(false);
    } else {
      await waitFor(() => fs.existsSync(entered), 15_000, () => "push hook did not report readiness");
      // The recorded fixture Viewer dies while its detached Git still holds the lock.
      expect(first.child.kill("SIGKILL")).toBe(true);
      await expectExit(first, null, "SIGKILL");
      await expectExit(start(), 0);
      expect(fs.readFileSync(count, "utf8").trim().split("\n")).toHaveLength(1);
      fs.writeFileSync(release, "");
      fs.unlinkSync(hold);
      await waitForPushExit();
      const expected = await box.git(box.worktree, "rev-parse", "HEAD");
      expect(await box.git(box.repo, "ls-remote", "origin", `refs/heads/${lane.branch}`)).toBe(`${expected}\trefs/heads/${lane.branch}`);
      await expectExit(start(), 0);
      expect(fs.readFileSync(count, "utf8").trim().split("\n")).toHaveLength(1);
      const recovered = loadPipelines()[0]!;
      expect(recovered.delivery!.operation!.state).toBe("settled");
      expect(recovered.delivery!.operation!.result).toMatchObject({ ok: true, remote: "published" });
    }
  } catch (error) {
    testError = { cause: error };
  } finally {
    await cleanup(() => fs.rmSync(hold, { force: true }));
    await Promise.all(children.map(async ({ child, closed }) => {
      await cleanup(() => stopFixtureTree(child));
      await cleanup(() => until(closed, 5_000));
    }));
    await cleanup(waitForPushExit);
    await Promise.all(pushProcesses.filter(process => processIdentityMayRun(process)).map(process => cleanup(() => stopFixtureIdentity(process))));
    if (abandonBeforeReady && !testError && !cleanupErrors.length) await cleanup(async () => {
      expect(await box.git(box.repo, "ls-remote", "origin", `refs/heads/${lane.branch}`)).toBe("");
    });
    await cleanup(() => fs.rmSync(box.root, { recursive: true, force: true }));
  }
  if (cleanupErrors.length) throw new AggregateError(testError ? [testError.cause, ...cleanupErrors] : cleanupErrors, "fixture push cleanup failed");
  if (testError) throw testError.cause;
}


test("continuation failures cannot starve later cancellation or host teardown across restart", async () => {
  const { h, lane } = await committing();
  const original = lane.runs[0]!.attempts[0]!;
  lane.runs[0]!.attempts = Array.from({ length: 17 }, (_, index) => ({ ...structuredClone(original), n: index + 1,
    accounting: { ...original.accounting!, repeatReason: index ? "unknown" as const : null },
    conversationId: `close-${index}`, launchId: null, paneId: null, agentPath: null, state: "running", verdict: null, completedAt: null }));
  lane.state = "closed"; lane.closedAt = h.ports.now(); lane.cursor = null;
  const pending = lane.runs[0]!.attempts.map(attempt => ({ stageId: "build", attempt: attempt.n,
    conversationId: attempt.conversationId!, agentPath: null, paneId: null, launchId: null }));
  lane.closeTeardown = { id: "fair-cancellation", phase: "pending", waitingForActivation: false, acknowledgeHosts: false, flow: null };
  lane.closeReport = { pending: structuredClone(pending), pendingContinuations: structuredClone(pending), status: "pending",
    stopped: [], alreadyStopped: [], unconfirmed: [], reviewers: [], acknowledged: [], stillRunning: [], notes: [], worktree: null };
  savePipelines([lane]);
  const cancellations = new Set<string>(), stops = new Set<string>();
  let actions = 0;
  h.ports.invalidateProviderContinuation = async id => { actions++; cancellations.add(id); if (id !== "close-16") throw new Error("temporary refusal"); };
  h.ports.stopStageAgent = async target => { actions++; stops.add(target.conversationId!); return { outcome: "stopped" }; };
  const closeLog = path.join(process.env.LLV_STATE_DIR!, "close-restart.log");
  for (let phase = 0; phase < 10; phase++) {
    actions = 0; await tickPipelinesController([], h.ports);
    expect(actions).toBeLessThanOrEqual(16);
    // A fresh process continues the persisted retry order and cursor.
    if (phase === 0) {
      const child = spawn(process.execPath, [path.resolve("src/lib/pipelines/fixtures/controllerJobResume.ts")], {
        cwd: process.cwd(), env: { ...process.env, LLV_CONTROLLER_CLOSE_LOG: closeLog }, stdio: ["ignore","pipe","pipe"],
      });
      let output = ""; child.stderr!.on("data", chunk => { output += chunk; });
      try { await until(new Promise<void>((resolve,reject) => {
        child.once("error",reject); child.once("close", code => code === 0 ? resolve() : reject(new Error(output)));
      }), 10_000); } finally { await stopFixtureProcess(child); }
      const childActions = fs.readFileSync(closeLog,"utf8").trim().split("\n");
      expect(childActions.length).toBeLessThanOrEqual(16);
      for (const action of childActions) {
        if (action.startsWith("cancel:")) cancellations.add(action.slice(7));
        else if (action.startsWith("stop:")) stops.add(action.slice(5));
      }
    }
  }
  expect(cancellations.size).toBe(17); expect(stops.size).toBe(17);
  const report = loadPipelines()[0]!.closeReport!;
  expect(report.pending).toEqual([]);
  expect(report.pendingContinuations).toHaveLength(16);
  expect(report.pendingContinuations!.every(item => item.detail?.includes("temporary refusal"))).toBe(true);
  // Ten controller passes and a real child restart must finish before the
  // next fixture resets the shared store. The child alone has a ten-second
  // deadline, beyond Bun's default five-second budget for this whole test.
}, 30_000);

test.each([0,1000])("resident terminal hosts use indexed peer ownership with %s retained peers", async history => {
  const { h, lane } = await committing();
  lane.state = "completed"; lane.cursor = null;
  const attempt = lane.runs[0]!.attempts[0]!;
  attempt.completedAt = h.ports.now(); attempt.state = "passed";
  const peer = structuredClone(lane); peer.id = "live-peer"; peer.state = "paused"; peer.delivery = undefined;
  Object.assign(peer, pipelineIdentity(peer.id, peer.task, peer.repoDir));
  peer.runs[0]!.attempts[0]!.state = "running";
  peer.runs[0]!.attempts[0]!.flowId = "attached-flow";
  const retained = Array.from({ length: history }, (_, index) => {
    const row = structuredClone(lane); row.id = `ownership-history-${index}`;
    Object.assign(row,pipelineIdentity(row.id,row.task,row.repoDir));
    row.state = "closed"; row.closedAt = h.ports.now();
    row.delivery = undefined; row.runs = row.runs.map(run => ({ ...run, attempts: [] }));
    return row;
  });
  savePipelines([lane, peer, ...retained]);
  h.ports.stageHostResident = async () => true;
  h.ports.conversationAgentActive = async () => false;
  let stopped = 0;
  h.ports.stopStageAgent = async () => { stopped++; return { outcome: "stopped" }; };
  const original = SqliteStateCollection.prototype.loadReadonly;
  const loads = spyOn(SqliteStateCollection.prototype, "loadReadonly").mockImplementation(function(this: SqliteStateCollection<unknown>, ...args) {
    if (new Error().stack?.match(/reconcileTerminalStageHosts/)) throw new Error("whole collection ownership read");
    return original.apply(this, args);
  });
  try {
    await tickPipelinesController([], h.ports);
    expect(stopped).toBe(0);
    expect(await controllerFlowAttached("attached-flow")).toBe(true);
    const rows = loadPipelines(); rows[1]!.runs[0]!.attempts[0]!.state = "passed"; savePipelines(rows);
    await tickPipelinesController([], h.ports);
    expect(stopped).toBe(2);
  } finally { loads.mockRestore(); }
});

test.each([64, 4096])("a closed lane with leftover review-flow cleanup ids keeps eligibility checks bounded with %s unlaunched attempts", async history => {
  const { h, lane } = await committing();
  const original = lane.runs[0]!.attempts[0]!;
  lane.state = "closed"; lane.cursor = null; lane.closedAt = h.ports.now();
  lane.runs[0]!.attempts = Array.from({ length: history }, (_, index) => ({ ...structuredClone(original), n: index + 1,
    accounting: { ...original.accounting!, repeatReason: index ? "unknown" as const : null },
    historical: true, state: "failed", verdict: { status: "fail" }, completedAt: lane.closedAt,
    conversationId: null, agentPath: null, paneId: null, launchId: null }));
  lane.runs[0]!.attempts.push({ ...structuredClone(original), n: history + 1,
    accounting: { ...original.accounting!, repeatReason: "unknown" as const }, historical: true,
    state: "running", verdict: null, completedAt: null, conversationId: "late-host", agentPath: "late-host-transcript", launchId: null });
  for (const attempt of lane.runs[0]!.attempts) delete attempt.activation;
  lane.terminalReap = { rounds: 0, stopped: 0, lastAt: lane.closedAt!, settledAt: null,
    settledAttempts: Array.from({ length: history }, (_, n) => `build:${n + 1}`) };
  lane.pendingReviewFlowCleanup = ["cleanup-flow"];
  savePipelines([lane]);
  const closed: string[] = [];
  h.ports.closeFlow = async id => { closed.push(id); return {}; };
  h.ports.conversationAgentActive = async () => true;
  let visits = 0;
  const some = Array.prototype.some;
  Array.prototype.some = function (predicate, thisArg) {
    const count = this.length > 0 && this[0] && typeof this[0] === "object" && "n" in this[0] && "effectiveRole" in this[0];
    return some.call(this, (value, index, array) => { if (count) visits++; return predicate.call(thisArg, value, index, array); });
  };
  try { await tickPipelinesController([], h.ports); }
  finally { Array.prototype.some = some; }
  expect(closed).toEqual([]);
  expect(visits).toBeLessThanOrEqual(256);
  expect((await selectPipelineControllerWork(Number.MAX_SAFE_INTEGER, [])).some(work => work.row_key === lane.id)).toBe(true);
}, 30_000);

test.each(["paused", "running"] as const)("complete warmed %s phases keep attempt visits and copies bounded as one lane grows", async state => {
  const { h, lane } = await committing();
  const exec = h.ports.exec;
  h.ports.exec = (command, args, ...rest) => {
    // The generic Git stub loads a full snapshot to find this branch. Keep
    // the same reply without counting fixture work as engine materialization.
    if (command === "git" && args[0] === "branch" && args[1] === "--show-current") return { code: 0, stdout: `${lane.branch}\n`, stderr: "" };
    return exec(command, args, ...rest);
  };
  lane.state = state; lane.cursor = state === "running" ? { ...lane.cursor!, state: "running" } : null;
  const original = lane.runs[0]!.attempts[0]!;
  for (const history of [32,4096]) {
    lane.runs[0]!.attempts = Array.from({ length: history }, (_, index) => ({ ...structuredClone(original), n: index + 1,
    accounting: { ...original.accounting!, repeatReason: index ? "unknown" as const : null },
      historical: true, state: "failed", verdict: { status: "fail" }, completedAt: h.ports.now(),
      conversationId: `retained-${index}`, agentPath: `retained-path-${index}`, paneId: null, launchId: null }));
    if (state === "running") lane.runs[0]!.attempts.push({ ...structuredClone(original), n: history + 1,
    accounting: { ...original.accounting!, repeatReason: "unknown" as const },
      state: "running", verdict: null, completedAt: null });
    lane.terminalReap = { rounds:1,stopped:history,lastAt:h.ports.now(),settledAt:h.ports.now(),
      settledAttempts:Array.from({ length:history },(_,n) => `build:${n+1}`) };
    savePipelines([lane]); await tickPipelinesController([], h.ports);
    const samples = [];
    for (let sample = 0; sample < (process.env.LLV_CONTROLLER_FIX_EVIDENCE ? 30 : 3); sample++) {
      // Fix the selected obligations across sizes and samples: the first
      // sixteen history references plus the distinct current running tail.
      const schedule = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"));
      try { schedule.query("UPDATE pipeline_tick_work SET attempt_cursor=0 WHERE row_key=?").run(lane.id); }
      finally { schedule.close(); }
      let visits = 0, copies = 0, maxSliceMs = 0, timerDelayMs = 0;
      const isAttempts = (value: unknown[]) => value.length > 0 && value[0] && typeof value[0] === "object" && "n" in value[0] && "effectiveRole" in value[0];
      const iterator = Array.prototype[Symbol.iterator];
      Array.prototype[Symbol.iterator] = function* () {
        const count = isAttempts(this);
        for (const value of iterator.call(this)) { if (count) visits++; yield value; }
        return undefined;
      };
      const some = Array.prototype.some;
      Array.prototype.some = function (predicate, thisArg) {
        const count = isAttempts(this);
        return some.call(this, (value, index, array) => { if (count) visits++; return predicate.call(thisArg,value,index,array); });
      };
      const clone = globalThis.structuredClone;
      globalThis.structuredClone = (value, options) => {
        if (value && typeof value === "object") {
          if ("runs" in value) { copies += (value as unknown as typeof lane).runs.reduce((n,run) => n+run.attempts.length,0); }
          else if ("n" in value && "effectiveRole" in value) { copies++; }
        }
        return clone(value,options);
      };
      const sync = performanceSpans.sync;
      performanceSpans.sync = ((site,work,rows,bytes) => {
        const at = performance.now();
        try { return sync.call(performanceSpans,site,work,rows,bytes); }
        finally { maxSliceMs = Math.max(maxSliceMs,performance.now()-at); }
      }) as typeof sync;
      const threadTicks = () => {
        if (process.platform !== "linux") return 0;
        const fields = fs.readFileSync(`/proc/self/task/${process.pid}/stat`,"utf8").split(") ")[1]!.split(" ");
        return Number(fields[11])+Number(fields[12]);
      };
      const before = threadTicks(), at = performance.now();
      let last = at;
      const timer = setInterval(() => { const now = performance.now(); timerDelayMs = Math.max(timerDelayMs,now-last-2); last = now; },2);
      try { await tickPipelinesController([],h.ports); await new Promise(resolve => setImmediate(resolve)); }
      finally {
        clearInterval(timer); performanceSpans.sync = sync; globalThis.structuredClone = clone;
        Array.prototype.some = some; Array.prototype[Symbol.iterator] = iterator;
      }
      samples.push({ visits, copies, wallMs: performance.now()-at, mainThreadMs: (threadTicks()-before)*10, maxSliceMs, timerDelayMs });
      expect(visits).toBeLessThanOrEqual(256);
      expect(copies).toBeLessThanOrEqual(128);
    }
    if (process.env.LLV_CONTROLLER_FIX_EVIDENCE) fs.appendFileSync(process.env.LLV_CONTROLLER_FIX_EVIDENCE,JSON.stringify({ state, history, samples })+"\n");
  }
},30_000);

test("new terminal batches retain five failed-stop opportunities across windows and restart", async () => {
  const { h, lane } = await committing();
  lane.state = "paused"; lane.cursor = null;
  const original = lane.runs[0]!.attempts[0]!;
  lane.runs[0]!.attempts = Array.from({ length: 18 },(_,index) => ({ ...structuredClone(original), n: index+1,
    accounting: { ...original.accounting!, repeatReason: index ? "unknown" as const : null },
    historical: true, state: "failed", verdict: { status: "fail" }, completedAt: h.ports.now(),
    conversationId: `terminal-${index}`, agentPath: `terminal-path-${index}`, paneId: null, launchId: null }));
  lane.terminalReap = { rounds: 4, stopped: 1, settledAt: h.ports.now(), lastAt: h.ports.now(), settledAttempts: ["build:1"] };
  savePipelines([lane]);
  const stops = new Map<number,number>();
  h.ports.stageHostResident = async () => true;
  h.ports.conversationAgentActive = async () => false;
  h.ports.stopStageAgent = async target => { stops.set(target.attempt,(stops.get(target.attempt) ?? 0)+1); return { outcome: "failed", error: "temporary stop failure" }; };
  for (let phase = 0; phase < 12; phase++) {
    await tickPipelinesController([],h.ports);
    const stored = loadPipelines()[0]!;
    for (const host of stored.unconfirmedHosts ?? []) expect(stops.get(host.attempt)).toBe(5);
    // Reopen the production store between windows. The controller's retry
    // custody must be sufficient without anything held by the prior pass.
    if (phase === 1) {
      const { spawnSync } = await import("node:child_process");
      const log = path.join(process.env.LLV_STATE_DIR!,"restarted-reap.log");
      const result = spawnSync(process.execPath,[path.resolve("src/lib/pipelines/fixtures/controllerJobResume.ts")],{
        env: { ...process.env,LLV_CONTROLLER_REAP_LOG: log },encoding:"utf8",timeout: 15_000 });
      expect(result.status).toBe(0);
      for (const attempt of fs.readFileSync(log,"utf8").trim().split("\n").map(Number)) stops.set(attempt,(stops.get(attempt) ?? 0)+1);
    }
  }
  expect(stops.size).toBe(17);
  expect([...stops.values()]).toEqual(Array(17).fill(5));
  expect(loadPipelines()[0]!.unconfirmedHosts).toHaveLength(17);
});

test("off-window survivor evidence prevents a fresh activation until a peer clears it", async () => {
  const { captureProcessIdentity } = await import("@/lib/processIdentity");
  const h = harness();
  await create(h.ports,BUILD_ONLY as never);
  await tickPipelines([],h.ports); await tickPipelines([],h.ports);
  const lane = loadPipelines()[0]!, original = lane.runs[0]!.attempts[0]!;
  lane.state = "running"; lane.cursor!.state = "pending";
  const history = Array.from({ length: 65 },(_,n) => ({ ...structuredClone(original),n: n+1,historical: true,
    accounting: { ...original.accounting!, repeatReason: n ? "unknown" as const : null },
    state: "failed" as const,verdict: { status: "fail" as const },completedAt: h.ports.now(),
    conversationId: null,agentPath: null,paneId: null,launchId: null }));
  history[64]!.unresolvedTermination = { recordedAt: h.ports.now(),error: "unverified descendant",survivors: [captureProcessIdentity(process.pid)!] };
  lane.runs[0]!.attempts = [...history,{ ...original,n: 66,accounting: { ...original.accounting!, repeatReason: "unknown" as const },state: "pending",conversationId: null,agentPath: null,paneId: null,launchId: null }];
  savePipelines([lane]);
  let spawns = 0;
  const spawnAgent = h.ports.spawnAgent;
  h.ports.spawnAgent = async (...args) => { spawns++; return spawnAgent(...args); };
  await tickPipelinesController([],h.ports);
  expect(spawns).toBe(0);
  expect(loadPipelines()[0]!.runs[0]!.attempts.at(-1)!.state).toBe("pending");
  const peer = loadPipelines(); delete peer[0]!.runs[0]!.attempts[64]!.unresolvedTermination; savePipelines(peer);
  await tickPipelinesController([],h.ports);
  expect(spawns).toBe(1);
});

test("lazy controller copies isolate discarded edits and checkpoint the whole retained lane", async () => {
  const { h,lane } = await committing();
  lane.state = "paused"; lane.cursor = null;
  const original = lane.runs[0]!.attempts[0]!;
  const samples: { history: number;wallMs: number;holdMs: number }[] = [];
  for (const history of [32,1024,4096]) {
    lane.runs[0]!.attempts = Array.from({ length: history },(_,n) => ({ ...structuredClone(original),n:n+1,accounting: { ...original.accounting!, repeatReason: n ? "unknown" as const : null },historical:true,
      conversationId:null,agentPath:null,paneId:null,launchId:null,state:"failed",verdict:{status:"fail"},completedAt:h.ports.now() }));
    savePipelines([lane]);
    const refs = new Map([[lane.id,(await controllerAttemptWindow(lane.id,-1,"")).window]]);
    await withControllerPipelineScope([lane.id],async () => {
      await withPipelineControllerMutation(rows => { rows[0]!.runs[0]!.attempts[0]!.output = "discarded"; },undefined,true);
      expect((await findControllerPipeline(lane.id))!.runs[0]!.attempts[0]!.output).toBe(original.output);
      let holdMs = 0;
      const start = performance.now();
      await withPipelineControllerMutation(async (rows,persist) => {
        rows[0]!.runs[0]!.attempts[0]!.output = "checkpointed";
        await persist([rows[0]!]);
      },ms => { holdMs = Math.max(holdMs,ms); },true);
      samples.push({ history,wallMs:performance.now()-start,holdMs });
    },undefined,refs);
    const stored = loadPipelines()[0]!;
    expect(stored.runs[0]!.attempts).toHaveLength(history);
    expect(stored.runs[0]!.attempts[0]!.output).toBe("checkpointed");
    expect(stored.runs[0]!.attempts.at(-1)!.output).toBe(original.output);
  }
  if (process.env.LLV_CONTROLLER_WRITE_EVIDENCE) fs.appendFileSync(process.env.LLV_CONTROLLER_WRITE_EVIDENCE,JSON.stringify({ checkpoints:samples })+"\n");
},30_000);

test("an off-window activation keeps its custody while the current attempt waits", async () => {
  const h = await reserveActivationOnly();
  const lane = loadPipelines()[0]!, original = lane.runs[0]!.attempts[0]!;
  const history = Array.from({ length: 65 },(_,n) => {
    const attempt = { ...structuredClone(original),n:n+1,accounting: { ...original.accounting!, repeatReason: n ? "unknown" as const : null },historical:true,state:"failed" as const,
      verdict:{status:"fail" as const},completedAt:h.ports.now() };
    delete attempt.activation;
    return attempt;
  });
  history[64]!.activation = structuredClone(original.activation!);
  const current = { ...structuredClone(original),n:66,accounting: { ...original.accounting!, repeatReason: "unknown" as const },state:"pending" as const };
  delete current.activation;
  lane.runs[0]!.attempts = [...history,current];
  savePipelines([lane]);
  let spawns = 0;
  h.ports.spawnAgent = async () => { spawns++; throw new Error("the off-window activation still owns custody"); };
  await tickPipelinesController([],h.ports);
  expect(spawns).toBe(0);
  expect(loadPipelines()[0]!.runs[0]!.attempts[64]!.activation?.id).toBe(original.activation!.id);
});

// The task module captures its root at import. The engine fixture then moves
// the pipeline registry. Exercise the shared SQLite schema used in service.
function bindingTest(name: string, run: () => Promise<void>) {
  test(name, async () => {
    const { TASKS_FILE } = await import("@/lib/tasks/store");
    const { seedForgeCommitAccount } = await import("@/test-helpers/forgeCommitAccount");
    const previous = process.env.LLV_STATE_DIR!;
    process.env.LLV_STATE_DIR = path.dirname(TASKS_FILE);
    try {
      seedForgeCommitAccount();
      await run();
    } finally {
      process.env.LLV_STATE_DIR = previous;
      saveTasks([]);
    }
  });
}

async function measureBinding(h: ReturnType<typeof harness>, firstTaskId: string, advance: () => void, passes = 3) {
  const samples = [];
  for (let pass = 0; pass < passes; pass++) {
    advance();
    let lists = 0, rows = 0, lookups = 0, longestMs = 0, spans = 0;
    const { loadReadonly, get } = SqliteStateCollection.prototype;
    const full = spyOn(SqliteStateCollection.prototype, "loadReadonly").mockImplementation(function(this: SqliteStateCollection<unknown>) {
      const result = loadReadonly.call(this);
      if ((result[0] as { id?: string })?.id === firstTaskId) { lists++; rows += result.length; }
      return result;
    });
    const keyed = spyOn(SqliteStateCollection.prototype, "get").mockImplementation(function(this: SqliteStateCollection<unknown>, key) {
      const result = get.call(this, key);
      if (key.startsWith("t:")) {
        lookups++;
        if (result != null) rows++;
      }
      return result;
    });
    const sync = performanceSpans.sync;
    performanceSpans.sync = ((site, work, count, bytes) => {
      if (site !== "controller.task-note") return sync.call(performanceSpans, site, work, count, bytes);
      const start = performance.now();
      try { return sync.call(performanceSpans, site, work, count, bytes); }
      finally { spans++; longestMs = Math.max(longestMs, performance.now() - start); }
    }) as typeof sync;
    let last = performance.now(), gapMs = 0;
    const sample = () => { const at = performance.now(); gapMs = Math.max(gapMs, at - last); last = at; };
    const timer = setInterval(sample, 1);
    try { await tickPipelinesController([], h.ports); sample(); }
    finally { clearInterval(timer); performanceSpans.sync = sync; full.mockRestore(); keyed.mockRestore(); }
    samples.push({ lists, rows, lookups, spans, longestMs, gapMs });
  }
  return samples;
}

bindingTest("an unbound controller lane reads no task list among 9000 cards and adopts a late fallback", async () => {
  const h = harness();
  const { buildPipeline } = await import("./store");
  const { stages, repoDir, project } = await create(h.ports, BUILD_ONLY as never);
  const lane = buildPipeline({ id: "unbound", task: "Waiting", stages, repoDir, project,
    srcPath: null, srcConversationId: null, publication: "internal", now: "2026-10-20T00:00:00Z" });
  lane.state = "needs_decision";
  lane.cursor = null;
  savePipelines([lane]);
  const tasks = Array.from({ length: 9000 }, (_, i) => {
    const task = boardTask(`unrelated-${i}`, lane.project);
    task.origin = { kind: "pipeline", key: `other-${i}`, refinement: "pending" };
    task.assignments = [{ conversationId: `conversation-${i}`, launchId: `launch-${i}`, path: `transcript-${i}`,
      state: "linked", at: task.createdAt, error: null, panePid: null }];
    return task;
  });
  saveTasks(tasks);
  let now = Date.parse("2026-10-20T00:00:00Z");
  h.ports.now = () => new Date(now).toISOString();
  const samples = await measureBinding(h, tasks[0]!.id, () => { now += PARKED_BACKSTOP_MS; });
  if (process.env.LLV_CONTROLLER_FIX_EVIDENCE) console.log("binding samples", JSON.stringify(samples));
  expect(samples.map(s => s.spans)).toEqual([1, 1, 1]);
  expect(samples.map(s => s.lists)).toEqual([0, 0, 0]);
  expect(samples.map(s => s.rows)).toEqual([0, 0, 0]);
  expect(loadPipelines()[0]!.taskIds).toEqual([]);
  saveTasks([{ ...tasks[0]!, origin: { kind: "pipeline", key: lane.id, refinement: "pending" } }, ...tasks.slice(1)]);
  await tickPipelinesController([], h.ports);
  expect(loadPipelines()[0]!.taskIds).toEqual([tasks[0]!.id]);
});

for (const kind of ["launchId", "agentPath", "conversationId"] as const) {
  bindingTest(`a parked lane adopts an edited alias card by ${kind} on the next pass`, async () => {
    const { h, lane } = await committing();
    const now = h.ports.now();
    h.ports.now = () => now;
    lane.state = "paused";
    lane.cursor = null;
    Object.assign(lane.runs[0]!.attempts[0]!, {
      conversationId: null, launchId: null, agentPath: null, [kind]: "matching-attempt",
    });
    savePipelines([lane]);
    const { persistProjectAliases } = await import("@/lib/projects/aliases");
    const card = boardTask("inherited", `prior-board-${kind}`);
    expect(persistProjectAliases([{ source: card.project, target: lane.project, displayName: "Board" }])).toBe(true);
    const assignment = { path: null, panePid: null, state: "linked" as const, error: null, at: now,
      [kind === "agentPath" ? "path" : kind]: "matching-attempt" };
    // Exercise both an absent key and a change of eligibility with the same key.
    if (kind === "conversationId") card.assignments = [{ ...assignment, state: "failed" }];
    saveTasks([card]);
    // Let the controller persist and then acknowledge the settled attempt.
    await tickPipelinesController([], h.ports);
    await tickPipelinesController([], h.ports);
    expect(loadPipelines()[0]!.taskIds).toEqual([]);
    expect(await selectPipelineControllerWork(Date.parse(now), [])).toEqual([]);
    const unrelated = { ...boardTask("unrelated", lane.project), assignments: [{ ...assignment,
      conversationId: "other", launchId: "other", path: "other" }] };
    saveTasks([card, unrelated]);
    expect(await selectPipelineControllerWork(Date.parse(now), [])).toEqual([]);
    const [selected] = await selectPipelineControllerWork(Date.parse(now), [], 1, [lane.id]);
    const eligible = { ...card, assignments: [assignment] };
    saveTasks([eligible, unrelated]);
    // A pass which saw the old generation cannot put the lane back to sleep.
    await acknowledgePipelineControllerWork(selected!, -1, Date.parse(now) + PARKED_BACKSTOP_MS, true);
    await tickPipelinesController([], h.ports);
    expect(loadPipelines()[0]!.taskIds).toEqual([card.id]);
    await tickPipelinesController([], h.ports);
    saveTasks([{ ...eligible, text: "Updated after binding" }, unrelated]);
    expect(await selectPipelineControllerWork(Date.parse(now), [])).toEqual([]);
  });
}

bindingTest("an unrelated edit during binding leaves a parked launch eligible at the same time", async () => {
  const { h, lane } = await committing();
  const now = h.ports.now();
  h.ports.now = () => now;
  lane.state = "paused";
  lane.cursor = null;
  Object.assign(lane.runs[0]!.attempts[0]!, { conversationId: null, agentPath: null, launchId: "eligible" });
  savePipelines([lane]);
  const unrelated = boardTask("other", lane.project);
  saveTasks([unrelated]);
  await tickPipelinesController([], h.ports);
  await tickPipelinesController([], h.ports);
  expect(await selectPipelineControllerWork(Date.parse(now), [])).toEqual([]);

  const card = boardTask("candidate", lane.project);
  card.assignments = [{ launchId: "eligible", path: null, panePid: null, state: "linked", error: null, at: now }];
  saveTasks([unrelated, card]);
  const version = await controllerPipelineVersion(lane.id);
  const { get } = SqliteStateCollection.prototype;
  let edited = false;
  const read = spyOn(SqliteStateCollection.prototype, "get").mockImplementation(function(this: SqliteStateCollection<unknown>, key) {
    if (!edited && key === "t:candidate") {
      edited = true;
      saveTasks([{ ...unrelated, text: "Revised" }, card]);
    }
    return get.call(this, key);
  });
  try { await tickPipelinesController([], h.ports); }
  finally { read.mockRestore(); }
  expect(edited).toBe(true);
  if (!loadPipelines()[0]!.taskIds.length) {
    expect(await controllerPipelineVersion(lane.id)).toBe(version);
    await tickPipelinesController([], h.ports);
  }
  expect(loadPipelines()[0]!.taskIds).toEqual([card.id]);
});

bindingTest("unbound activation admits membership after an alias change without reading 9000 cards", async () => {
  const { persistProjectAliases } = await import("@/lib/projects/aliases");
  const { prepareTaskRows, loadTasksByIds } = await import("@/lib/tasks/store");
  const h = await reserveActivationOnly(BUILD_ONLY as never);
  const lane = loadPipelines()[0]!;
  expect(lane.taskIds).toEqual([]);
  const tasks = Array.from({ length: 9000 }, (_, i) => boardTask(`other-${i}`, "other-board"));
  saveTasks(tasks);
  prepareTaskRows();
  expect(persistProjectAliases([{ source: "older-board", target: lane.project, displayName: "Board" }])).toBe(true);
  const registry = new AgentRegistry(path.join(stateDir(), "binding-registry.json"));
  let admitted = false;
  h.ports.spawnAgent = async (input, reserved) => {
    const begun = await registry.beginSpawnRequestAsync({
      engine: input.role.engine, cwd: lane.repoDir, transport: "structured", launchProfile: { project: lane.project, title: input.title },
      clientAttemptId: input.clientAttemptId, requestDigest: "binding-request", memberships: [input.membership],
      origin: { kind: "container", container: "pipeline", containerId: lane.id, creatorConversationId: null },
    });
    if (begun.kind !== "created") throw new Error("expected a fresh reservation");
    const { launchId, conversationId } = begun.receipt;
    admitted = registry.spawnReceiptForClientAttempt(input.clientAttemptId)?.membershipAdmitted === true;
    const identity = { launchId, conversationId, accountId: null };
    await reserved(identity);
    return { ...identity, sessionId: "session", transcript: "stage.jsonl", paneId: null };
  };
  try {
    const [sample] = await measureBinding(h, tasks[0]!.id, () => {}, 1);
    if (process.env.LLV_CONTROLLER_FIX_EVIDENCE) console.log("reservation sample", JSON.stringify(sample));
    expect(admitted, loadPipelines()[0]!.runs[0]!.attempts[0]!.error ?? "missing admission").toBe(true);
    const [bound] = loadPipelines();
    expect(bound!.taskIds).toHaveLength(1);
    const [task] = loadTasksByIds(new Set(bound!.taskIds));
    expect(task?.origin).toMatchObject({ kind: "pipeline", key: lane.id });
    expect(task?.assignments[0]?.launchId).toBe(bound!.runs[0]!.attempts[0]!.launchId);
    expect(sample!.lists).toBe(0);
    expect(sample!.lookups).toBeLessThan(10);
  } finally { registry.close(); }
});

bindingTest("a preparation change at membership commit retries the same reservation before recording it", async () => {
  const { productionLaunchMembershipPorts } = await import("@/lib/tasks/launchMembership");
  const { persistProjectAliases } = await import("@/lib/projects/aliases");
  const { loadTasks, prepareTaskRows } = await import("@/lib/tasks/store");
  const lane = await create(harness().ports, BUILD_ONLY as never);
  saveTasks([boardTask("unrelated")]);
  prepareTaskRows();
  const registry = new AgentRegistry(path.join(stateDir(), "retry-registry.json"));
  const launches: string[] = [];
  const commit = productionLaunchMembershipPorts.commit;
  const admission = spyOn(productionLaunchMembershipPorts, "commit").mockImplementation((input, mode) => {
    launches.push(input.identity.launchId!);
    if (launches.length === 1) persistProjectAliases([{ source: "prior-retry-board", target: lane.project, displayName: "Board" }]);
    return commit(input, mode);
  });
  try {
    const request = {
      engine: "codex" as const, cwd: lane.repoDir, transport: "structured" as const,
      launchProfile: { title: "Retry membership" }, clientAttemptId: "retry-membership", requestDigest: "retry-membership",
      origin: { kind: "container" as const, container: "pipeline" as const, containerId: lane.id, creatorConversationId: null },
    };
    expect((await registry.beginSpawnRequestAsync(request)).kind).toBe("created");
    const receipt = registry.spawnReceiptForClientAttempt(request.clientAttemptId)!;
    expect(launches).toEqual([receipt.launchId, receipt.launchId]);
    expect(receipt.membershipAdmitted).toBe(true);
    expect((await registry.beginSpawnRequestAsync(request)).kind).toBe("replay");
    const cards = loadTasks().filter(task => task.origin?.key === lane.id);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.assignments.map(row => row.launchId)).toEqual([receipt.launchId]);
  } finally { admission.mockRestore(); registry.close(); }
});

bindingTest("a legacy authentication park skips 9000 unrelated cards and refuses a task running elsewhere", async () => {
  const { h, lane } = await committing();
  const attempt = lane.runs[0]!.attempts[0]!;
  lane.state = "needs_decision";
  lane.stateDetail = `${attempt.effectiveRole.engine} account requires authentication`;
  delete lane.controlGeneration;
  Object.assign(attempt, { state: "needs_decision", error: lane.stateDetail, completedAt: h.ports.now(),
    launchId: null, agentPath: null, conversationId: null, paneId: null, verdict: null });
  delete attempt.activation;
  savePipelines([lane]);
  const tasks = Array.from({ length: 9000 }, (_, i) => boardTask(`other-${i}`, lane.project));
  tasks.at(-1)!.machine = ["bbbbbbbb", "bbbb", "4bbb", "8bbb", "bbbbbbbbbbbb"].join("-");
  saveTasks(tasks);
  let admissions = 0, now = Date.parse(h.ports.now());
  h.ports.now = () => new Date(now).toISOString();
  h.ports.resolveProjectSpawn = () => {
    admissions++;
    return { kind: "exhausted", resetsAt: null, allowedAccountIds: [] };
  };
  const advance = () => { now += PARKED_BACKSTOP_MS; };
  const samples = await measureBinding(h, tasks[0]!.id, advance);
  if (process.env.LLV_CONTROLLER_FIX_EVIDENCE) console.log("provider samples", JSON.stringify(samples));
  expect(admissions).toBe(3);
  expect(samples.map(s => s.lists)).toEqual([0, 0, 0]);
  expect(samples.map(s => s.rows)).toEqual([0, 0, 0]);

  lane.taskIds = [tasks.at(-1)!.id];
  savePipelines([lane]);
  const linked = await measureBinding(h, tasks[0]!.id, advance);
  expect(linked.map(s => s.lists)).toEqual([0, 0, 0]);
  expect(linked.map(s => s.rows)).toEqual([1, 1, 1]);
  expect(admissions).toBe(3);
  expect(loadPipelines()[0]!.state).toBe("needs_decision");
});

bindingTest("indexed fallback retries a changed lane and preserves assignment precedence, aliases and order", async () => {
  const { h, lane } = await committing();
  lane.state = "paused";
  lane.cursor = null;
  const attempt = lane.runs[0]!.attempts[0]!;
  Object.assign(attempt, { conversationId: null, launchId: null, agentPath: null });
  savePipelines([lane]);
  const assignment = { path: null, panePid: null, state: "linked" as const, error: null, at: lane.createdAt };
  const pathOnly = { ...assignment, path: "binding-path" };
  const conversation = { ...assignment, conversationId: "binding-conversation" };
  const launch = { ...assignment, launchId: "binding-launch" };
  saveTasks([
    { ...boardTask("path", lane.project), assignments: [pathOnly, pathOnly] },
    { ...boardTask("wrong-conversation", lane.project), assignments: [{ ...launch, conversationId: "different" }] },
    { ...boardTask("wrong-launch", lane.project), assignments: [{ ...pathOnly, launchId: "different" }] },
    { ...boardTask("failed", lane.project), assignments: [{ ...conversation, state: "failed" }] },
    { ...boardTask("foreign", "unrelated-board"), assignments: [conversation] },
    { ...boardTask("conversation", "binding-predecessor"), assignments: [conversation] },
    { ...boardTask("launch", lane.project), assignments: [launch] },
  ]);
  await tickPipelinesController([], h.ports);
  expect(loadPipelines()[0]!.taskIds).toEqual([]);
  const { persistProjectAliases } = await import("@/lib/projects/aliases");
  expect(persistProjectAliases([{ source: "binding-predecessor", target: lane.project, displayName: "Board" }])).toBe(true);
  Object.assign(attempt, { conversationId: conversation.conversationId, launchId: launch.launchId, agentPath: pathOnly.path });
  savePipelines([lane]);
  await tickPipelinesController([], h.ports);
  expect(loadPipelines()[0]!.taskIds).toEqual(["path", "conversation", "launch"]);
});

bindingTest("indexed fallback sees a reservation before the attempt identities are persisted", async () => {
  const h = harness();
  const lane = await create(h.ports, BUILD_ONLY as never);
  const spawn = h.ports.spawnAgent;
  let bound: string[] | undefined;
  h.ports.spawnAgent = (input, reserved) => spawn(input, async identity => {
    saveTasks([{ ...boardTask("inherited", lane.project), assignments: [{
      conversationId: identity.conversationId, path: null, panePid: null, state: "linked", error: null, at: lane.createdAt,
    }] }]);
    await reserved(identity);
    bound = loadPipelines()[0]!.taskIds;
  });
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  expect(bound).toEqual(["inherited"]);
});

test("a cold task store rebuilds binding keys and invalidates a miss on task edits", () => {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR!, "binding-"));
  const file = path.join(root, "tasks.json");
  try {
    const task = boardTask("prior");
    task.assignments = [{ conversationId: "prior-conversation", path: null, panePid: null, state: "linked", at: task.createdAt, error: null }];
    saveTasks([task], file);
    const db = new Database(path.join(root, "state.sqlite"));
    try {
      db.exec("DROP INDEX task_binding_lookup; DELETE FROM task_binding_refs");
    } finally { db.close(); }
    const child = Bun.spawnSync([process.execPath, "-e", `
      import { loadTasksByIds, loadPipelineBindingTasks, saveTasks } from "./src/lib/tasks/store";
      const [task] = loadTasksByIds(new Set(["prior"]));
      const read = () => loadPipelineBindingTasks("lane", "unchanged").map(t => t.id);
      const inherited = loadPipelineBindingTasks("lane", { ...task.assignments[0], agentPath: null }).map(t => t.id);
      const miss = read();
      saveTasks([{ ...task, origin: { kind: "pipeline", key: "lane", refinement: "pending" } }]);
      const added = read();
      saveTasks([]);
      console.log(JSON.stringify([inherited, miss, added, read()]));
    `], { env: { ...process.env, LLV_STATE_DIR: root }, timeout: 10_000 });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    expect(JSON.parse(child.stdout.toString())).toEqual([["prior"], [], ["prior"], []]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("indexed fallback membership preserves off-window conversation, launch and path precedence", async () => {
  const { adoptPipelineFallbackTask } = await import("./engine");
  const { lane } = await committing();
  const original = lane.runs[0]!.attempts[0]!;
  for (const identity of [
    { conversationId:"older-conversation",launchId:"older-launch",agentPath:"older-path" },
    { conversationId:null,launchId:"older-launch",agentPath:"older-path" },
    { conversationId:null,launchId:null,agentPath:"older-path" },
  ]) {
    lane.runs[0]!.attempts = [...Array.from({ length:64 },(_,n) => ({ ...structuredClone(original),n:n+1,accounting: { ...original.accounting!, repeatReason: n ? "unknown" as const : null },
      conversationId:null,launchId:null,agentPath:null })),{ ...structuredClone(original),n:65,accounting: { ...original.accounting!, repeatReason: "unknown" as const },...identity }];
    for (const conversationId of [null,"older-conversation","other-conversation"]) for (const launchId of [null,"older-launch","other-launch"]) {
      const tasks = [{ id:"inherited-task",project:lane.project,assignments:[{ state:"linked",conversationId,launchId,path:"older-path" }] }];
      const expected = structuredClone(lane); expected.taskIds = [];
      const bound = adoptPipelineFallbackTask(expected,tasks as never);
      const candidate = structuredClone(lane); candidate.taskIds = [];
      await withControllerPipelineScope([lane.id],async () => {
        expect(adoptPipelineFallbackTask(candidate,tasks as never)).toBe(bound);
        expect(candidate.taskIds).toEqual(expected.taskIds);
      },undefined,new Map([[lane.id,[]]]));
    }
  }
});


test.each(["snapshot", "evidence"] as const)("a stale %s preparation leaves only its lane pending while peers finish the same pass", async kind => {
  const { h, lane } = await committing();
  const rows = ["stale-lane","fresh-peer"].map(id => {
    const row = structuredClone(lane); row.id = id;
    Object.assign(row,pipelineIdentity(id,row.task,row.repoDir));
    row.state = "paused"; row.cursor = null; row.runs = row.runs.map(run => ({ ...run,attempts: [] }));
    row.delivery = undefined; row.publication = "internal";
    row.unconfirmedHosts = [{ stageId: "build",attempt: 1,conversationId: id,agentPath: null,paneId: id,
      operationId: null,detail: "pending disappearance",at: h.ports.now() }];
    return row;
  });
  savePipelines(rows);
  const observed: string[] = [];
  h.ports.stageHostResident = async target => { observed.push(target.conversationId!); return true; };
  const original = SqliteStateCollection.prototype.pipelineControllerCandidate;
  let stale = true;
  const read = spyOn(SqliteStateCollection.prototype,"pipelineControllerCandidate").mockImplementation(function(this: SqliteStateCollection<unknown>, key) {
    if (stale && key === "stale-lane") { stale = false; throw kind === "snapshot" ? new StateSnapshotChangedError() : new PipelineStoreError("pipeline evidence changed during preparation"); }
    return original.call(this,key);
  });
  try { await tickPipelinesController([],h.ports); }
  finally { read.mockRestore(); }
  expect(observed).toEqual(["fresh-peer"]);
  const db = new Database(path.join(process.env.LLV_STATE_DIR!,"state.sqlite"),{ readonly: true });
  try { expect(db.query("SELECT dirty,attempt_cursor FROM pipeline_tick_work WHERE row_key='stale-lane'").get())
    .toEqual({ dirty: 1,attempt_cursor: 0 }); }
  finally { db.close(); }
  await tickPipelinesController([],h.ports);
  expect(observed).toContain("stale-lane");
});

test("scoped selectors reuse one read connection across all lane and attempt reads", async () => {
  const { h, lane } = await committing();
  lane.state = "paused"; lane.cursor = null; lane.runs = lane.runs.map(run => ({ ...run,attempts: [] }));
  lane.delivery = undefined; lane.publication = "internal";
  savePipelines([lane,...Array.from({ length: 3 },(_,i) => {
    const peer = structuredClone(lane); peer.id = `reader-peer-${i}`;
    Object.assign(peer,pipelineIdentity(peer.id,peer.task,peer.repoDir)); return peer;
  })]);
  await tickPipelinesController([],h.ports);
  resetStateReadonlyConnectionCountForTests();
  await withControllerPipelineScope([lane.id], async () => {
    for (let n = 0; n < 3; n++) {
      for (const kind of ["running","hosts","cleanup","pending-stage","publication"] as const) await selectControllerPipelines(kind);
      await findControllerPipeline(lane.id); await controllerAttemptWindow(lane.id,0,"build");
      await controllerPipelineVersion(lane.id); await controllerFlowAttached("absent");
    }
  });
  await tickPipelinesController([],h.ports);
  expect(stateReadonlyConnectionCountForTests()).toBeLessThanOrEqual(1);
});


test("a lane edit during awaited evidence preserves that edit and lets its peer finish", async () => {
  const { h, lane } = await committing();
  const rows = ["awaited-lane","awaited-peer"].map(id => {
    const row = structuredClone(lane); row.id = id;
    Object.assign(row,pipelineIdentity(id,row.task,row.repoDir));
    row.state = "paused"; row.delivery = undefined; row.publication = "internal";
    row.cursor!.state = "running";
    Object.assign(row.runs[0]!.attempts[0]!,{ historical: true,state: "running",verdict: null,
      agentPath: `/fixture/${id}.jsonl`,conversationId: id,launchId: null });
    return row;
  });
  savePipelines(rows);
  const observed: string[] = [];
  let change = true;
  h.ports.durableTurnEvidence = async (_engine,pathname) => {
    observed.push(pathname);
    if (change && pathname === "/fixture/awaited-lane.jsonl") {
      change = false;
      await withPipelineMutation(async (fresh,persist) => {
        fresh.find(row => row.id === "awaited-lane")!.stateDetail = "concurrent lane edit";
        await persist([fresh.find(row => row.id === "awaited-lane")!]);
      });
    }
    return null;
  };
  await tickPipelinesController([],h.ports);
  expect(observed).toContain("/fixture/awaited-peer.jsonl");
  expect(loadPipelines().find(row => row.id === "awaited-lane")!.stateDetail).toBe("concurrent lane edit");
  const db = new Database(path.join(process.env.LLV_STATE_DIR!,"state.sqlite"),{ readonly: true });
  try { expect(db.query("SELECT dirty,attempt_cursor FROM pipeline_tick_work WHERE row_key='awaited-lane'").get())
    .toEqual({ dirty: 1,attempt_cursor: 0 }); }
  finally { db.close(); }
});


test("refused preparations retain their windows and advance the durable fair walk across restart", async () => {
  const { h, lane } = await committing();
  const rows = Array.from({ length: 20 },(_,i) => {
    const row = structuredClone(lane); row.id = `refused-${i.toString().padStart(2,"0")}`;
    Object.assign(row,pipelineIdentity(row.id,row.task,row.repoDir));
    row.state = "paused"; row.cursor = null; row.runs = row.runs.map(run => ({ ...run,attempts: [] }));
    row.delivery = undefined; row.publication = "internal"; return row;
  });
  savePipelines(rows);
  const observed = new Set<string>();
  const read = spyOn(SqliteStateCollection.prototype,"pipelineControllerCandidate").mockImplementation(key => {
    observed.add(key); throw new StateSnapshotChangedError();
  });
  try { await tickPipelinesController([],h.ports); }
  finally { read.mockRestore(); }
  expect(observed.size).toBe(4);
  const source = `import { SqliteStateCollection,StateSnapshotChangedError } from "./src/lib/state/sqliteStateStore.ts";
    import { tickPipelinesController } from "./src/lib/pipelines/controllerPass.ts";
    const seen=new Set();
    SqliteStateCollection.prototype.pipelineControllerCandidate=function(key){seen.add(key);throw new StateSnapshotChangedError();};
    for(let i=0;i<20;i++)await tickPipelinesController([]);
    console.log(JSON.stringify([...seen]));`;
  const child = Bun.spawnSync({ cmd: [process.execPath,"-e",source],env: { ...process.env,LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1" },stdout: "pipe",stderr: "pipe" });
  expect(child.exitCode).toBe(0);
  const resumed = JSON.parse(child.stdout.toString()) as string[];
  expect(resumed.some(key => !observed.has(key))).toBe(true);
  expect(new Set([...observed,...resumed]).size).toBe(20);
  const db = new Database(path.join(process.env.LLV_STATE_DIR!,"state.sqlite"),{ readonly: true });
  try { expect(db.query("SELECT COUNT(*) AS n FROM pipeline_tick_work WHERE dirty=1 AND attempt_cursor=0").get()).toEqual({ n: 20 }); }
  finally { db.close(); }
});


test("a coalesced controller pass captures its deadline after already-ready runtime work", async () => {
  await settlePipelineControllerJobs();
  const h = harness();
  let clock = "2026-10-16T00:00:00.000Z";
  const captured: string[] = [];
  h.ports.now = () => { captured.push(clock); return clock; };
  const runtimeReady = new Promise<void>(resolve => setImmediate(() => {
    clock = "2026-10-16T00:01:00.000Z";
    resolve();
  }));
  const first = tickPipelinesController([], h.ports);
  expect(tickPipelinesController([], h.ports)).toBe(first);
  await first;
  await runtimeReady;
  expect(captured.length).toBeGreaterThan(0);
  expect(captured[0]).toBe("2026-10-16T00:01:00.000Z");
});


test("nested controller jobs retain their bounded attempt selection", async () => {
  const { h, lane } = await committing();
  const original = lane.runs[0]!.attempts[0]!;
  lane.runs[0]!.attempts = Array.from({ length: 1024 }, (_, n) => ({ ...structuredClone(original), n: n + 1,
    accounting: { ...original.accounting!, repeatReason: n ? "unknown" as const : null },
    historical: true, state: "failed", output: "x".repeat(4096), launchId: null, verdict: { status: "fail" } }));
  lane.runs[0]!.attempts.push({ ...original, n: 1025, accounting: { ...original.accounting!, repeatReason: "unknown" as const } });
  savePipelines([lane]);
  const refs = await controllerAttemptWindow(lane.id, 0, "build");
  const references = new Map([[lane.id, [...refs.window, ...refs.current]]]);
  const { controllerReferences, controllerTickFingerprint } = await import("./controllerScope");
  await withControllerPipelineScope([lane.id], async () => {
    await withControllerPipelineScope([lane.id], async () => {
      expect(controllerReferences(lane.id)?.length).toBeLessThanOrEqual(18);
      expect(controllerReferences(lane.id)).toBeDefined();
      const current = await findControllerPipeline(lane.id);
      expect(controllerTickFingerprint(current!).length).toBeLessThan(150_000);
    });
  }, new Set(refs.window.map(ref => JSON.stringify([lane.id, ref.stageId, ref.n]))), references);
});


test("settlement polling reads revisions without cloning retained lane history", () => withControllerAuditState(async () => {
  const { h, lane } = await committing();
  const original = lane.runs[0]!.attempts[0]!;
  lane.runs[0]!.attempts = Array.from({ length: 1024 }, (_, n) => ({ ...structuredClone(original), n: n + 1,
    accounting: { ...original.accounting!, repeatReason: n ? "unknown" as const : null },
    historical: true, state: "failed", output: "x".repeat(4096), launchId: null, verdict: { status: "fail" } }));
  lane.runs[0]!.attempts.push({ ...original, n: 1025, accounting: { ...original.accounting!, repeatReason: "unknown" as const } });
  const peers = Array.from({ length: 16 }, (_, n) => {
    const peer = structuredClone(lane); peer.id = `poll-peer-${n}`;
    Object.assign(peer, pipelineIdentity(peer.id, peer.task, peer.repoDir));
    peer.state = "paused"; peer.cursor = { ...lane.cursor!, state: "running" };
    peer.runs = [{ ...lane.runs[0]!, attempts: [{ ...original, state: "running", verdict: null,
      launchId: null, conversationId: null, agentPath: null, paneId: null }] }];
    peer.delivery = undefined;
    return peer;
  });
  savePipelines([lane, ...peers]);
  const entered = latch(), release = latch();
  const exec = h.ports.exec;
  let held = false;
  h.ports.exec = async (command, args, cwd, env, options) => {
    if (!held && options?.inheritFd !== undefined) { held = true; entered.resolve(); await release.promise; }
    return exec(command, args, cwd, env, options);
  };
  try {
    await tickPipelinesController([], h.ports);
    await until(entered.promise, 10_000);
    const reads = spyOn(SqliteStateCollection.prototype, "get");
    try {
      const samples = [];
      for (let n = 0; n < (process.env.LLV_CONTROLLER_POLL_EVIDENCE ? 3 : 1); n++) {
        const cpu = process.cpuUsage(), at = performance.now();
        let last = at, gaps = 0, maxGapMs = 0;
        const timer = setInterval(() => { const now = performance.now(), gap = now-last-10;
          maxGapMs = Math.max(maxGapMs, gap); if (gap >= 50) gaps++; last = now; },10);
        try { await new Promise(resolve => setTimeout(resolve, process.env.LLV_CONTROLLER_POLL_EVIDENCE ? 3000 : 250)); }
        finally { clearInterval(timer); }
        const used = process.cpuUsage(cpu);
        samples.push({ cpuMs: (used.user+used.system)/1000, wallMs: performance.now()-at, gaps, maxGapMs,
          load: (await import("node:os")).loadavg() });
      }
      if (process.env.LLV_CONTROLLER_POLL_EVIDENCE) fs.appendFileSync(process.env.LLV_CONTROLLER_POLL_EVIDENCE,
        JSON.stringify({ lanes:17, attempts:1025, samples })+"\n");
      expect(reads.mock.calls).toHaveLength(0);
    } finally { reads.mockRestore(); }
  } finally { release.resolve(); await settlePipelineControllerJobs(); }
}), 15_000);


test("shared compact authority observations pin each job's lane and colliding peers", async () => {
  const { lane } = await committing();
  const peer = structuredClone(lane); peer.id = "authority-peer";
  Object.assign(peer, pipelineIdentity(peer.id, peer.task, peer.repoDir));
  peer.state = "closed"; peer.closedAt = "2026-10-22T00:00:00Z"; peer.cursor = null;
  peer.runs = peer.runs.map(run => ({ ...run, attempts: [] })); peer.delivery = {
    target: { repository: "fixture-repo", remote: "origin", branch: `refs/heads/${lane.branch}` },
    disposition: "comparison", publish: "disabled", active: false, ownerId: lane.id, epoch: 1, journal: [],
  };
  savePipelines([lane, peer]);
  const { stageBranchOwnershipReader } = await import("./stageBranch");
  const owner = stageBranchOwnershipReader(lane), other = stageBranchOwnershipReader(peer);
  const originalOwner = await owner.read(), originalOther = await other.read();
  await withPipelineMutation(async (rows, persist) => {
    const current = rows.find(row => row.id === lane.id)!;
    current.task += " changed";
    Object.assign(current, pipelineIdentity(current.id, current.task, current.repoDir));
    await persist([current]);
  });
  expect(await owner.read()).not.toBe(originalOwner);
  expect(await other.read()).not.toBe(originalOther);
});

test.each([
  ["direct", "pinned", "dirty", 1], ["direct", "followed", "dirty", 1],
  ["queued", "pinned", "dirty", 1], ["queued", "followed", "dirty", 1],
  ["direct", "pinned", "due", 1], ["direct", "followed", "due", 1],
  ["queued", "pinned", "due", 1], ["queued", "followed", "due", 1],
  ["direct", "pinned", "due", 2], ["direct", "pinned", "due", 3],
  ["direct", "pinned", "mixed-due", 2],
] as const)("a %s lane with a %s base starts as %s despite %i repeatedly timed-out peers",
  (admission, base, readiness, blockerCount) => withControllerAuditState(() => auditPeerRotation(admission, base, readiness, blockerCount)));

/* A controller pass hands provisioning to a detached job (#4460) that keeps
   working after the pass returns. Its Git work takes milliseconds of real
   time; let it finish before reading the lane or moving the fixture clock. */
async function provisioningSettled(): Promise<void> {
  await until(waitForProvisioningJobsForTests(), 10_000);
}

async function auditPeerRotation(admission: "direct" | "queued", base: "pinned" | "followed",
  readiness: "dirty" | "due" | "mixed-due", blockerCount: number) {
  const { realExec } = await import("@/lib/workflows/provision");
  const { realProvisionExec } = await import("./git");
  const { StoreBusyBeforeAdmissionError } = await import("@/lib/state/fileTransaction");
  const store = await import("./store");
  const queue = await import("./creationQueue");
  const h = harness();
  const epoch = Date.parse("2026-11-18T00:00:00.000Z");
  let elapsed = 0;
  h.ports.now = () => new Date(epoch + elapsed).toISOString();
  await create(h.ports, BUILD_ONLY as never);
  await tickPipelines([], h.ports); await tickPipelines([], h.ports);
  const blocker = loadPipelines()[0]!;
  Object.assign(blocker, { id: "always-dirty", state: "needs_decision", delivery: undefined });
  Object.assign(blocker, pipelineIdentity(blocker.id, blocker.task, blocker.repoDir));
  const oldAttempt = blocker.runs[0]!.attempts[0]!;
  Object.assign(oldAttempt, { state: "needs_decision", conversationId: "conversation_blocked_stop" });
  oldAttempt.providerWait = { condition: { kind: "host_death", label: "host died", scope: null, resetLabel: null },
    accountId: null, text: "host died", turnTs: epoch, tries: 0, startedAt: h.ports.now(), resumeAt: h.ports.now(), resetsAt: null };
  const blockers = Array.from({ length: blockerCount }, (_, index) => {
    const peer = structuredClone(blocker);
    peer.id = `always-dirty-${index}`;
    Object.assign(peer, pipelineIdentity(peer.id, peer.task, peer.repoDir));
    Object.assign(peer.runs[0]!.attempts[0]!, { conversationId: `conversation_blocked_stop_${index}` });
    return peer;
  });
  const blockerConversations = new Map(blockers.map(peer => [peer.runs[0]!.attempts[0]!.conversationId, peer.id]));
  savePipelines(blockers);
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR!, "provision-under-load-"));
  const repo = path.join(root, "repo");
  const origin = path.join(root, "origin.git");
  fs.mkdirSync(repo);
  const git = async (cwd: string, ...args: string[]) => {
    const result = await realExec("git", args, cwd, {
      GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "noreply@example.invalid",
      GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "noreply@example.invalid",
      GIT_AUTHOR_DATE: h.ports.now(), GIT_COMMITTER_DATE: h.ports.now(),
    });
    if (result.code !== 0) throw new Error(result.stderr || result.stdout);
    return result.stdout.trim();
  };
  await git(repo, "init", "--initial-branch=main");
  await git(repo, "-c", "commit.gpgSign=false", "commit", "--allow-empty", "-m", "base");
  const sha = await git(repo, "rev-parse", "HEAD");
  await git(root, "clone", "--bare", repo, origin);
  await git(repo, "remote", "add", "origin", origin);

  let entered = latch(), release = latch();
  let enteredBlocker: string | undefined;
  const visitedBlockers = new Set<string>();
  const mixedDue = readiness === "mixed-due";
  const block = async (peer: string) => {
    enteredBlocker = peer;
    visitedBlockers.add(peer);
    entered.resolve();
    await release.promise;
  };
  h.ports.conversationOperatorStopped = async id => {
    const peer = blockerConversations.get(id);
    if (!mixedDue && peer !== undefined) await block(peer);
    return false;
  };
  const fixtureExec = h.ports.exec;
  h.ports.exec = async (command, args, cwd, env, options) => {
    const peer = blockers.find(peer => peer.worktreeDir === cwd);
    if (mixedDue && peer && command === "git" && args[0] === "branch" && args[1] === "--show-current") await block(peer.id);
    return cwd.startsWith(root + path.sep)
      ? realExec(command, args, cwd, env, options) : fixtureExec(command, args, cwd, env, options);
  };
  let adds = 0, fetches = 0;
  h.ports.provisionExec = (command, args, cwd, signal, options) => {
    if (args[0] === "worktree" && args[1] === "add") adds++;
    if (args[0] === "fetch") fetches++;
    return realProvisionExec(command, args, cwd, signal, options);
  };
  h.ports.worktreePresent = fs.existsSync;

  const diagnostics: Array<{ pipelineId: string; at: string; phase: string; admission?: string; step?: string; status?: string }> = [];
  const trace = "[flow pipeline provisioning] ";
  const quiet = process.env.LLV_QUIET_DIAGNOSTICS;
  delete process.env.LLV_QUIET_DIAGNOSTICS;
  const info = spyOn(console, "info").mockImplementation(message => {
    if (typeof message === "string" && message.startsWith(trace)) diagnostics.push(JSON.parse(message.slice(trace.length)));
  });
  const db = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"));
  try {
    setSystemTime(new Date(epoch));
    const busy = admission === "queued" ? spyOn(store, "createPipelineWithDelivery").mockRejectedValueOnce(
      new StoreBusyBeforeAdmissionError("fixture store busy before admission"),
    ) : undefined;
    const created = await (async () => {
      try {
        return await createPipelineFromRequest({ task: "Ready under load", spec: "First attempt under load", repoDir: repo,
          stages: BUILD_ONLY as never, publication: "internal", ...(base === "pinned" ? { baseRef: sha } : {}),
        }, h.ports, { queueWhenBusy: true, creationRequest: { key: "busy-controller-create", digest: "fixture-create" } });
      } finally { busy?.mockRestore(); }
    })();
    const lane = created.pipeline!;
    expect(lane.state).toBe("provisioning");
    expect(Boolean(created.queued)).toBe(admission === "queued");
    expect(fs.existsSync(lane.worktreeDir)).toBe(false);
    expect((await findControllerPipeline(lane.id))?.id ?? null).toBe(admission === "queued" ? null : lane.id);

    const timers: Array<{ active: boolean; callback: () => void }> = [];
    const log: string[] = [];
    const budget = mixedDue ? 15_000 : 500;
    const controller = new FlowPipelineController({
      tickPipelines: entries => tickPipelinesController(entries, h.ports),
      now: () => epoch + elapsed, monotonicNow: () => elapsed,
      scan: async () => ({ files: [], complete: false }),
      publishHeartbeat: () => {},
      scheduleTimeout: callback => { const timer = { active: true, callback }; timers.push(timer); return timer; },
      clearTimeout: timer => { (timer as typeof timers[number]).active = false; },
      log: message => { log.push(message); },
    }, { phaseDeadlineMs: budget, requestDeadlineMs: budget, maxPasses: 1 });
    for (let pass = 0; pass < 8; pass++) {
      entered = latch(); release = latch(); enteredBlocker = undefined;
      // Drive the blockers through the normal generation trigger. The
      // controller records selection, then each hung call expires before ack.
      for (const peer of blockers) {
        db.query("UPDATE state_rows SET value_json=json_set(value_json,'$.stateDetail',?) WHERE collection='pipelines' AND row_key=?")
          .run(`peer update ${pass}`, peer.id);
      }
      const setDue = db.query("UPDATE pipeline_tick_work SET dirty=0,due_at=? WHERE row_key=?");
      if (mixedDue) setDue.run(epoch - 1, blockers[0]!.id);
      if (readiness !== "dirty" && pass === 0) setDue.run(epoch, lane.id);
      const tick = controller.tick();
      let blocked = false;
      await until(Promise.race([tick, entered.promise.then(() => { blocked = true; })]));
      /* The pass hands provisioning to a detached job (#4460). With a mixed-due
         peer it runs beside the peer's hung Git call; its own Git work takes
         milliseconds of the budget the peer holds, so it finishes before the
         fixture clock jumps. */
      if (mixedDue) await provisioningSettled();
      elapsed += budget;
      setSystemTime(new Date(epoch + elapsed));
      const readWork = db.query<{ generation: number; dirty: number; attempt_cursor: number }, [string]>(
        "SELECT generation,dirty,attempt_cursor FROM pipeline_tick_work WHERE row_key=?",
      );
      const timedOutPeer = enteredBlocker;
      const before = timedOutPeer === undefined ? null : readWork.get(timedOutPeer);
      if (blocked) {
        // The production selection transaction must already be durable.
        expect(db.query<{ row_key: string }, []>("SELECT row_key FROM pipeline_tick_cursor WHERE id=1").get()?.row_key).toBe(timedOutPeer);
        expect(before).toMatchObject({ dirty: mixedDue && timedOutPeer === blockers[0]!.id ? 0 : 1 });
        timers.findLast(timer => timer.active)!.callback();
      }
      await until(tick);
      if (timedOutPeer !== undefined) expect(readWork.get(timedOutPeer)).toEqual(before);
      release.resolve();
      await settlePipelineControllerJobs();
      // Likewise, the job's Git work finishes before the next pass moves the clock.
      await provisioningSettled();
      if (mixedDue && process.env.LLV_COLD_CONTROLLER_EVIDENCE) {
        const dueCursor = db.query<{ row_key: string }, []>("SELECT row_key FROM pipeline_tick_priority_cursor WHERE kind='due'").get();
        console.log("mixed-due-audit", JSON.stringify({ pass, timedOutPeer, dueCursorAtOldPeer: dueCursor?.row_key === blockers[0]!.id,
          cold: readWork.get(lane.id), phases: diagnostics.filter(event => event.pipelineId === lane.id).map(event => event.phase) }));
      }
    }
    const deadlines = log.filter(line => line.includes(mixedDue ? "port.exec" : "port.conversationOperatorStopped")).length;
    const attempts = (await findControllerPipeline(lane.id))?.runs[0]?.attempts;
    if (process.env.LLV_COLD_CONTROLLER_EVIDENCE) {
      const cursor = db.query<{ row_key: string }, []>("SELECT row_key FROM pipeline_tick_cursor WHERE id=1").get();
      console.log("dirty-peer-rotation-audit", JSON.stringify({ admission, base, readiness, blockerCount, deadlines,
        attempts: attempts?.length ?? 0, cursorAtBlocker: blockers.some(peer => peer.id === cursor?.row_key) }));
    }
    expect(deadlines).toBeGreaterThan(0);
    expect(visitedBlockers.size).toBe(blockerCount);
    expect(attempts).toMatchObject([{ n: 1, state: "running" }]);
    expect(h.spawnInputs.filter(input => input.cwd === lane.worktreeDir)).toHaveLength(1);
    expect(adds).toBe(1);
    expect(fetches).toBe(base === "pinned" ? 0 : 1);
    expect(await git(lane.worktreeDir, "rev-parse", "HEAD")).toBe(sha);
    expect((await git(repo, "worktree", "list", "--porcelain")).split("\n").filter(line => line === `worktree ${lane.worktreeDir}`)).toHaveLength(1);
    expect(queue.listQueuedPipelineCreations()).toEqual([]);
    const events = diagnostics.filter(event => event.pipelineId === lane.id);
    const { startedAt } = (await findControllerPipeline(lane.id))!.runs[0]!.attempts[0]!;
    expect(events[0]).toEqual({ pipelineId: lane.id, at: new Date(epoch).toISOString(), phase: "accepted", admission });
    expect(startedAt).toEqual(expect.any(String));
    expect(events.at(-1)).toEqual({ pipelineId: lane.id, at: startedAt!, phase: "first-attempt" });
    const firstGit = events.findIndex(event => event.phase.startsWith("git-"));
    expect(events.slice(1, firstGit).some(event => event.phase === "scheduler-selected")).toBe(true);
    // The job's step views and per-pass selections interleave; the Git work is the exact sequence.
    expect(events.filter(event => event.phase.startsWith("git-"))).toEqual(
      ["common-directory", ...(base === "pinned" ? [] : ["fetch"]), "worktree-add"].flatMap(step => [
        { pipelineId: lane.id, at: expect.any(String), phase: "git-started", step },
        { pipelineId: lane.id, at: expect.any(String), phase: "git-finished", step, status: "ok" },
      ]));
    const times = events.map(event => Date.parse(event.at));
    expect(times).toEqual([...times].sort((a, b) => a - b));
    // The job applies its checkout in a pass of its own (#4460): one pass more than the in-pass provisioner took.
    expect(Date.parse(startedAt!) - epoch).toBeLessThanOrEqual(5 * budget);
  } finally {
    release.resolve();
    await settlePipelineStopReadLanes();
    await settlePipelineControllerJobs();
    db.close();
    info.mockRestore();
    setSystemTime();
    if (quiet !== undefined) process.env.LLV_QUIET_DIAGNOSTICS = quiet;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test.each(["recovers", "exhausts"] as const)("a classified provisioning lock retry %s across controller processes", async outcome => {
  const f = await realWorktreeLane("provision-lock-restart", BUILD_ONLY as never);
  const initial = Date.parse("2026-11-18T00:00:00.000Z");
  const iso = (offset: number) => new Date(initial + offset).toISOString();
  f.h.ports.now = () => iso(0);
  const source = `
    import { defaultPipelinePorts } from "./src/lib/pipelines/engine.ts";
    import { realProvisionExec } from "./src/lib/pipelines/git.ts";
    import { tickPipelinesController } from "./src/lib/pipelines/controllerPass.ts";
    import { settlePipelineControllerJobs } from "./src/lib/pipelines/controllerJobs.ts";
    import { registerPipelineTick } from "./src/lib/pipelines/controllerSignal.ts";
    registerPipelineTick(async () => {});
    const ports = defaultPipelinePorts();
    ports.now = () => process.env.LLV_FIXTURE_RETRY_AT;
    ports.structuredDeliveryPublication = () => "unbound";
    ports.worktreeDiskWait = () => null;
    ports.cpuAdmissionReconcile = async () => {};
    ports.scheduleTick = () => {};
    let adds = 0;
    ports.provisionExec = async (...args) => {
      if (args[1][0] === "worktree" && args[1][1] === "add") adds++;
      return realProvisionExec(...args);
    };
    await tickPipelinesController([], ports);
    await settlePipelineControllerJobs();
    // The pass hands provisioning to a detached job (#4460) that this process owns until it finishes.
    const { waitForProvisioningJobsForTests } = await import("./src/lib/pipelines/provisioningJob.ts");
    await waitForProvisioningJobsForTests();
    console.log(adds);
  `;
  const runAt = async (offset: number) => {
    const child = Bun.spawn([process.execPath, "-e", source], {
      env: { ...process.env, LLV_QUIET_DIAGNOSTICS: "1", LLV_FIXTURE_RETRY_AT: iso(offset), LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const result = Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    try {
      await until(result, 10_000);
      const [exit, stdout, stderr] = await result;
      expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" });
      return Number(stdout.trim());
    } finally {
      if (child.exitCode === null) child.kill();
      await child.exited;
    }
  };
  try {
    const created = await createPipelineFromRequest({ task: "Retry a held ref", repoDir: f.repo, baseRef: f.base,
      stages: BUILD_ONLY as never, publication: "internal" }, f.h.ports);
    const lane = created.pipeline!;
    const lock = path.join(f.repo, ".git", "refs", "heads", `${lane.branch}.lock`);
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, "");
    await tickPipelinesController([], f.h.ports);
    await settlePipelineControllerJobs();
    await provisioningSettled();
    const waiting = (await findControllerPipeline(lane.id))!;
    expect(waiting.stateDetail).toContain("a Git lock was held");
    /* The lock held the admitted add, so the job keeps the backoff and the
       ordinary wait defers rolling that add back (#4460). */
    expect(waiting.provisioningJob).toMatchObject({ status: "waiting", retryAt: initial + 5_000, admittedAdd: {
      previousWait: { startedAt: iso(0), retryAfter: iso(5_000), rounds: 1, budgetMs: 180_000 } } });
    expect(await runAt(4_999)).toBe(0);
    expect((await findControllerPipeline(lane.id))?.provisioningWait).toEqual(waiting.provisioningWait);
    if (outcome === "exhausts") {
      /* The retry budget counts the time a lane spends inside its backoffs;
         a lane left idle past one does not spend it (#4460). Each new process
         takes the retry its predecessor booked until the budget is gone. */
      let retries = 0, last = 0;
      for (; retries < 12; retries++) {
        const job = (await findControllerPipeline(lane.id))?.provisioningJob;
        if (job?.status !== "waiting" || job.retryAt === undefined) break;
        last = job.retryAt - initial;
        expect(await runAt(last)).toBe(1);
      }
      const parked = await findControllerPipeline(lane.id);
      expect(retries).toBeGreaterThan(1);
      expect(last).toBeLessThanOrEqual(180_000);
      expect(parked?.stateDetail).toContain("retry-stage");
      expect(parked).toMatchObject({ state: "needs_decision", baseRef: f.base,
        stateDetail: expect.stringContaining("a Git lock was held") });
      expect(parked?.runs[0]?.attempts).toEqual([]);
      expect(await runAt(last + 1_000)).toBe(0);
      expect(fs.existsSync(lane.worktreeDir)).toBe(false);
    } else {
      fs.rmSync(lock);
      expect(await runAt(5_000)).toBe(1);
      expect(await f.git(lane.worktreeDir, "rev-parse", "HEAD")).toBe(f.base);
      f.h.ports.now = () => iso(5_000);
      for (let round = 0; round < 3; round++) await tickPipelinesController([], f.h.ports);
      expect(f.h.spawnInputs.filter(input => input.cwd === lane.worktreeDir)).toHaveLength(1);
      expect((await findControllerPipeline(lane.id))?.runs[0]?.attempts).toMatchObject([{ n: 1, state: "running" }]);
      expect((await findControllerPipeline(lane.id))?.provisioningWait).toBeUndefined();
    }
  } finally {
    await settlePipelineControllerJobs();
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("provisioning yields the controller phase and has capacity while all publishers wait", async () => {
  const h = harness();
  const lane = await create(h.ports, BUILD_ONLY as never, { repoDir: "/repo-a" });
  const peer = structuredClone(lane);
  peer.id = "fast-provision-peer";
  peer.repoDir = "/repo-b";
  peer.delivery = undefined;
  Object.assign(peer, pipelineIdentity(peer.id, peer.task, peer.repoDir));
  savePipelines([lane, peer]);
  const entered = latch(), release = latch(), peerReady = latch();
  const unregister = registerPipelineTick(async () => {
    if ((await findControllerPipeline(peer.id))?.state === "running") peerReady.resolve();
  });
  const exec = h.ports.exec;
  h.ports.exec = (command, args, cwd, env, options) => {
    if (cwd === peer.worktreeDir && args[0] === "branch" && args[1] === "--show-current")
      return { code: 0, stdout: peer.branch + "\n", stderr: "" };
    if (cwd === peer.worktreeDir && args[0] === "symbolic-ref")
      return { code: 0, stdout: `refs/heads/${peer.branch}\n`, stderr: "" };
    return exec(command, args, cwd, env, options);
  };
  h.ports.provisionExec = async (command, args, cwd, signal) => {
    if (args.includes("--git-common-dir")) {
      if (cwd === lane.repoDir) { entered.resolve(); await release.promise; }
      return { code: 0, stdout: cwd + "/.git", stderr: "" };
    }
    if (signal?.aborted) return { code: null, stdout: "", stderr: "cancelled" };
    return exec(command, args, cwd);
  };
  let tick: Promise<unknown> | undefined;
  try {
    for (let i = 0; i < 4; i++) expect(startPipelineControllerJob(
      `waiting-publisher-${i}`, () => release.promise, async () => "unchanged")).toBe(true);
    tick = tickPipelinesController([], h.ports);
    await until(tick);
    await until(entered.promise);
    await until(peerReady.promise);
    expect((await findControllerPipeline(lane.id))?.state).toBe("provisioning");
    expect((await findControllerPipeline(peer.id))?.state).toBe("running");
    await until(tickPipelinesController([], h.ports));
    // The first running pass creates the attempt; its new activation enters
    // the bounded attempt window on the following pass.
    await until(tickPipelinesController([], h.ports));
    expect(h.spawnInputs.some(input => input.cwd === peer.worktreeDir)).toBe(true);
  } finally { release.resolve(); await tick; await settlePipelineControllerJobs(); await provisioningSettled(); unregister(); }
  expect((await findControllerPipeline(lane.id))?.state).toBe("running");
});

test.each(["failure", "pause", "remove", "branch", "owner"] as const)("a detached provisioning %s settles against the current lane", async change => {
  const h = harness();
  const lane = await create(h.ports, BUILD_ONLY as never);
  const entered = latch(), release = latch();
  const exec = h.ports.exec;
  h.ports.provisionExec = async (command, args, cwd, signal) => {
    if (args.includes("--git-common-dir")) {
      entered.resolve(); await release.promise;
      if (change === "failure") return { code: 1, stdout: "", stderr: "fixture common directory refused" };
    }
    if (signal?.aborted) return { code: null, stdout: "", stderr: "cancelled" };
    return exec(command, args, cwd);
  };
  let tick: Promise<unknown> | undefined;
  try {
    tick = tickPipelinesController([], h.ports);
    await until(tick);
    await until(entered.promise);
    if (change === "remove") savePipelines([]);
    if (["pause", "branch", "owner"].includes(change)) {
      const current = loadPipelines()[0]!;
      if (change === "pause") { current.state = "paused"; current.pausedState = "provisioning"; }
      if (change === "branch") {
        current.task += " edited";
        Object.assign(current, pipelineIdentity(current.id, current.task, current.repoDir));
      }
      if (change === "owner") current.delivery!.epoch++;
      savePipelines([current]);
    }
  } finally {
    release.resolve(); await tick; await settlePipelineControllerJobs();
    if (change === "failure") await provisioningSettled();
  }
  const current = await findControllerPipeline(lane.id);
  if (change === "remove") expect(current).toBeNull();
  else if (change === "pause") expect(current?.state).toBe("paused");
  else if (change === "branch" || change === "owner") expect(current?.state).toBe("provisioning");
  else {
    expect(current?.state).toBe("needs_decision");
    // The provisioning job (#4460) parks with the step it could not finish.
    expect(current?.stateDetail).toContain("resolving the pipeline Git directory failed");
  }
  expect(h.spawnInputs).toHaveLength(0);
  expect(pipelineControllerJobLanes()).toEqual([]);
});

test("a new controller process resumes active and repository-waiting provisioning after its job owner exits", async () => {
  const h = harness();
  const lane = await create(h.ports, BUILD_ONLY as never);
  lane.baseBranch = "main"; lane.baseRef = "1".repeat(40);
  lane.baseRefPinned = true; lane.lastPassedCommit = lane.baseRef;
  const peer = structuredClone(lane);
  peer.id = "restart-repository-waiter"; peer.delivery = undefined;
  Object.assign(peer, pipelineIdentity(peer.id, peer.task, peer.repoDir));
  savePipelines([lane, peer]);
  const source = `
    const { defaultPipelinePorts } = await import("./src/lib/pipelines/engine.ts");
    const { tickPipelinesController } = await import("./src/lib/pipelines/controllerPass.ts");
    const { settlePipelineControllerJobs, startPipelineControllerJob } = await import("./src/lib/pipelines/controllerJobs.ts");
    const { registerPipelineTick } = await import("./src/lib/pipelines/controllerSignal.ts");
    registerPipelineTick(async () => {});
    const ports = defaultPipelinePorts();
    ports.structuredDeliveryPublication = () => "unbound";
    ports.cpuAdmissionReconcile = async () => {};
    ports.worktreeDiskWait = () => null;
    ports.scheduleTick = () => {};
    let lookups = 0;
    let repositoryWaiterReady;
    const repositoryWaiter = new Promise(resolve => { repositoryWaiterReady = resolve; });
    ports.provisionExec = async (command, args) => {
      if (args.includes("--git-common-dir")) {
        if (++lookups === 2) repositoryWaiterReady();
        return { code: 0, stdout: "/fixture/common.git", stderr: "" };
      }
      if (args[0] === "worktree" && args[1] === "add" && process.argv[1] === "hold") {
        await repositoryWaiter;
        await new Promise(resolve => setImmediate(resolve));
        // Three spare permits prove the second lane is outside capacity.
        for (let i = 0; i < 3; i++) if (!startPipelineControllerJob(
          "restart-capacity-" + i, () => new Promise(() => {}), async () => "unchanged", "provisioning"))
          throw new Error("repository waiter retained active capacity");
        console.log("provision-entered");
        await new Promise(() => {});
      }
      if (args[0] === "show-ref" || args.some(arg => arg.startsWith("refs/heads/")))
        return { code: 1, stdout: "", stderr: "" };
      return { code: 0, stdout: args[0] === "rev-parse" ? "1".repeat(40) : "", stderr: "" };
    };
    // Each pass hands provisioning to detached jobs (#4460) that this process owns until they finish.
    const { waitForProvisioningJobsForTests } = await import("./src/lib/pipelines/provisioningJob.ts");
    const { findControllerPipeline } = await import("./src/lib/pipelines/store.ts");
    /* The exited owner still holds the repository turn on record; the new
       process takes it over on a later retry, so it drives passes until both
       lanes start, within a bound. */
    for (const stopBy = performance.now() + 20_000; ;) {
      await tickPipelinesController([], ports);
      await settlePipelineControllerJobs();
      await waitForProvisioningJobsForTests();
      const rows = await Promise.all(${JSON.stringify([lane.id, peer.id])}.map(id => findControllerPipeline(id)));
      if (rows.every(row => row?.state !== "provisioning") || performance.now() > stopBy) break;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  `;
  // Lock-wait diagnostics would otherwise reach the child's stderr, which must stay empty.
  const childEnv = { ...process.env, LLV_QUIET_DIAGNOSTICS: "1" };
  const child = spawn(process.execPath, ["-e", source, "hold"], { env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
  const entered = latch();
  child.stdout!.on("data", data => { if (String(data).includes("provision-entered")) entered.resolve(); });
  try {
    // A cold child imports the whole engine before its first pass reaches the add.
    await until(entered.promise, 15_000);
    expect((await findControllerPipeline(lane.id))?.state).toBe("provisioning");
    expect((await findControllerPipeline(peer.id))?.state).toBe("provisioning");
  } finally { await stopFixtureProcess(child); }
  const resumed = Bun.spawn([process.execPath, "-e", source, "resume"],
    { env: childEnv, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [code, stderr] = await Promise.all([resumed.exited, new Response(resumed.stderr).text()]);
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  expect((await findControllerPipeline(lane.id))?.state).toBe("running");
  expect((await findControllerPipeline(peer.id))?.state).toBe("running");
});

test("provisioning job admission is bounded separately and returns capacity after settlement", async () => {
  const release = latch();
  try {
    for (let i = 0; i < 4; i++) expect(startPipelineControllerJob(
      `bounded-provision-${i}`, () => release.promise, async () => "unchanged", "provisioning")).toBe(true);
    expect(startPipelineControllerJob("fifth-provision", async () => {}, async () => "unchanged", "provisioning")).toBe(false);
    expect(startPipelineControllerJob("independent-settlement", () => release.promise, async () => "unchanged")).toBe(true);
    expect(startPipelineControllerJob("bounded-provision-0", async () => {}, async () => "unchanged", "provisioning")).toBe(false);
  } finally { release.resolve(); await settlePipelineControllerJobs(); }
  expect(startPipelineControllerJob("next-provision", async () => {}, async () => "unchanged", "provisioning")).toBe(true);
  await settlePipelineControllerJobs();
  expect(pipelineControllerJobLanes()).toEqual([]);
});

test.each(["resolve", "reject"] as const)("repository waiters reacquire bounded capacity after their wait: %s", async outcome => {
  const rejects = outcome === "reject";
  const predecessor = latch(), waiting = [latch(), latch()], resumed = [latch(), latch()];
  const finish = [latch(), latch()], active = Array.from({ length: 4 }, () => latch());
  const order: number[] = [], failures: unknown[] = [];
  const refusal = new Error("fixture predecessor refused");
  try {
    for (let i = 0; i < 2; i++) expect(startPipelineControllerJob(`repository-waiter-${i}`, async waitOutsideCapacity => {
      waiting[i]!.resolve();
      try { await waitOutsideCapacity(predecessor.promise.then(() => { if (rejects) throw refusal; })); }
      catch (error) { failures.push(error); }
      order.push(i); resumed[i]!.resolve();
      await finish[i]!.promise;
    }, async () => "unchanged", "provisioning")).toBe(true);
    await until(Promise.all(waiting.map(row => row.promise)));
    expect(pipelineControllerJobLanes()).toEqual(["repository-waiter-0", "repository-waiter-1"]);
    expect(startPipelineControllerJob("repository-waiter-0", async () => {}, async () => "unchanged", "provisioning")).toBe(false);
    for (let i = 0; i < active.length; i++) expect(startPipelineControllerJob(
      `active-repository-${i}`, () => active[i]!.promise, async () => "unchanged", "provisioning")).toBe(true);
    predecessor.resolve();
    await new Promise(resolve => setImmediate(resolve));
    expect(order).toEqual([]);
    active[0]!.resolve();
    await until(resumed[0]!.promise);
    expect(order).toEqual([0]);
    expect(startPipelineControllerJob("excess-active-repository", async () => {}, async () => "unchanged", "provisioning")).toBe(false);
    finish[0]!.resolve();
    await until(resumed[1]!.promise);
    expect(order).toEqual([0, 1]);
    expect(failures).toEqual(rejects ? [refusal, refusal] : []);
    expect(startPipelineControllerJob("excess-active-repository", async () => {}, async () => "unchanged", "provisioning")).toBe(false);
  } finally {
    predecessor.resolve();
    for (const row of [...active, ...finish]) row.resolve();
    await settlePipelineControllerJobs();
  }
  expect(startPipelineControllerJob("after-repository-wait", async () => {}, async () => "unchanged", "provisioning")).toBe(true);
  await settlePipelineControllerJobs();
  expect(pipelineControllerJobLanes()).toEqual([]);
});

test.each(["success", "failure", "pause", "remove", "branch", "owner"] as const)("repository-waiting provisioning rechecks authority after its predecessor: %s", change => withControllerAuditState(async () => {
  const h = harness();
  const lane = await create(h.ports, BUILD_ONLY as never, { repoDir: "/linked-a" });
  const peer = structuredClone(lane), unrelated = structuredClone(lane);
  for (const [row, id, repo] of [[peer, "linked-peer", "/linked-b"], [unrelated, "unrelated-peer", "/other-repo"]] as const) {
    row.id = id; row.repoDir = repo; row.delivery = undefined;
    Object.assign(row, pipelineIdentity(row.id, row.task, row.repoDir));
  }
  savePipelines([lane]);
  const entered = latch(), release = latch(), peerLookup = latch(), otherReady = latch();
  const unregister = registerPipelineTick(async () => {
    if ((await findControllerPipeline(unrelated.id))?.state === "running") otherReady.resolve();
  });
  const exec = h.ports.exec;
  let peerLookups = 0, peerCommands = 0, holding = false;
  h.ports.provisionExec = async (command, args, cwd) => {
    if (args.includes("--git-common-dir")) {
      if (cwd === peer.repoDir) { peerLookups++; peerLookup.resolve(); }
      return { code: 0, stdout: cwd === unrelated.repoDir ? "/other-common.git" : "/linked-common.git", stderr: "" };
    }
    if (cwd === peer.repoDir || cwd === peer.worktreeDir) peerCommands++;
    if (!holding && cwd === lane.repoDir && args[0] === "worktree" && args[1] === "add") {
      holding = true; entered.resolve(); await release.promise;
      if (change === "failure") return { code: 1, stdout: "", stderr: "fatal: fixture worktree refused" };
    }
    return exec(command, args, cwd);
  };
  try {
    await until(tickPipelinesController([], h.ports));
    // The worktree command runs under the common-directory owner. Admit the
    // contenders while that command is held and retain the selected cursor.
    await until(entered.promise);
    // Provisioning runs as the lane's own job (#4460), which holds the add.
    expect((await findControllerPipeline(lane.id))?.provisioningJob?.status).toBe("running");
    await withDeliveryMutationAsync(tx => { tx.put(peer); tx.put(unrelated); }, 2);
    await until(tickPipelinesController([], h.ports));
    await until(peerLookup.promise);
    await until(otherReady.promise);
    // The predecessor's job still holds its add, so read the waiter's own job once it books the wait.
    for (const settleBy = performance.now() + 5_000; performance.now() < settleBy;) {
      if ((await findControllerPipeline(peer.id))?.provisioningJob?.status === "waiting") break;
      await Bun.sleep(10);
    }
    expect((await findControllerPipeline(peer.id))?.provisioningJob?.waitReason).toBe("waiting-for-provisioning-turn");
    expect(peerLookups).toBe(1);
    expect(peerCommands).toBe(0);
    expect((await findControllerPipeline(peer.id))?.state).toBe("provisioning");
    expect((await findControllerPipeline(unrelated.id))?.state).toBe("running");
    if (["pause", "remove", "branch", "owner"].includes(change)) {
      const rows = loadPipelines(), current = rows.find(row => row.id === peer.id)!;
      if (change === "pause") { current.state = "paused"; current.pausedState = "provisioning"; }
      if (change === "branch") {
        current.task += " edited";
        Object.assign(current, pipelineIdentity(current.id, current.task, current.repoDir));
      }
      if (change === "owner") {
        current.delivery = structuredClone(lane.delivery);
        current.delivery!.ownerId = current.id; current.delivery!.epoch++;
        current.delivery!.target.branch = `refs/heads/${current.branch}`;
      }
      savePipelines(change === "remove" ? rows.filter(row => row.id !== peer.id) : rows);
    }
  } finally { release.resolve(); await settlePipelineControllerJobs(); await provisioningSettled(); unregister(); }
  if (change === "success" || change === "failure") {
    // The predecessor's job hands the repository turn on; the waiter's own job takes it.
    for (let pass = 0; pass < 6 && (await findControllerPipeline(peer.id))?.state === "provisioning"; pass++) {
      await until(tickPipelinesController([], h.ports)); await settlePipelineControllerJobs(); await provisioningSettled();
    }
  }
  const current = await findControllerPipeline(peer.id);
  if (change === "success" || change === "failure") {
    expect(peerCommands).toBeGreaterThan(0);
    expect(current?.state).toBe("running");
    if (change === "failure") expect((await findControllerPipeline(lane.id))?.state).toBe("needs_decision");
  } else {
    expect(peerCommands).toBe(0);
    if (change === "remove") expect(current).toBeNull();
    else expect(current?.state).toBe(change === "pause" ? "paused" : "provisioning");
  }
}), 10_000);

test("four linked provisioning lanes leave capacity for a later independent launch", async () => {
  const h = harness();
  const lane = await create(h.ports, BUILD_ONLY as never, { repoDir: "/linked-0" });
  const linked = [lane, ...Array.from({ length: 3 }, (_, i) => {
    const row = structuredClone(lane);
    row.id = `linked-${i + 1}`; row.repoDir = `/linked-${i + 1}`; row.delivery = undefined;
    Object.assign(row, pipelineIdentity(row.id, row.task, row.repoDir));
    return row;
  })];
  savePipelines(linked);
  const entered = latch(), release = latch(), linkedLookups = latch(), independentReady = latch();
  let independent: typeof lane | undefined, lookups = 0, linkedCommands = 0, holding = false;
  const unregister = registerPipelineTick(async () => {
    if (independent && (await findControllerPipeline(independent.id))?.state === "running") independentReady.resolve();
  });
  const exec = h.ports.exec;
  h.ports.exec = (command, args, cwd, env, options) => {
    if (independent && cwd === independent.worktreeDir) {
      if (args[0] === "branch" && args[1] === "--show-current") return { code: 0, stdout: independent.branch, stderr: "" };
      if (args[0] === "symbolic-ref") return { code: 0, stdout: `refs/heads/${independent.branch}`, stderr: "" };
    }
    return exec(command, args, cwd, env, options);
  };
  h.ports.provisionExec = async (command, args, cwd) => {
    if (args.includes("--git-common-dir")) {
      if (linked.some(row => row.repoDir === cwd) && ++lookups === 4) linkedLookups.resolve();
      return { code: 0, stdout: cwd === independent?.repoDir ? "/independent.git" : "/linked.git", stderr: "" };
    }
    if (linked.some(row => row.repoDir === cwd || row.worktreeDir === cwd)) {
      linkedCommands++;
      if (!holding) { holding = true; entered.resolve(); await release.promise; }
    }
    return exec(command, args, cwd);
  };
  try {
    await until(tickPipelinesController([], h.ports));
    await until(entered.promise);
    await until(linkedLookups.promise);
    const created = await createPipelineFromRequest({ task: "Independent lane", spec: "Provision beside a held repository", repoDir: "/independent", stages: BUILD_ONLY as never, publication: "internal" }, h.ports);
    expect(created.pipeline).toBeDefined();
    independent = created.pipeline!;
    await until(tickPipelinesController([], h.ports));
    await until(independentReady.promise);
    // The running lane's activation enters the attempt window on a following pass; drive a bounded few.
    for (let pass = 0; pass < 6 && !h.spawnInputs.some(input => input.cwd === independent!.worktreeDir); pass++) {
      await until(tickPipelinesController([], h.ports));
    }
    expect(h.spawnInputs.filter(input => input.cwd === independent!.worktreeDir)).toHaveLength(1);
    expect(linkedCommands).toBe(1);
    for (const row of linked) expect((await findControllerPipeline(row.id))?.state).toBe("provisioning");
    // Each waiting job re-resolves its repository when it retries its turn (#4460).
    expect(lookups).toBeGreaterThanOrEqual(4);
  } finally { release.resolve(); await settlePipelineControllerJobs(); await provisioningSettled(); unregister(); }
  // The repository turn passes from lane to lane, one job at a time.
  for (let pass = 0; pass < 12 && (await Promise.all(linked.map(row => findControllerPipeline(row.id)))).some(row => row?.state === "provisioning"); pass++) {
    h.advanceWallClock(5_000);
    await until(tickPipelinesController([], h.ports)); await settlePipelineControllerJobs(); await provisioningSettled();
  }
  for (const row of linked) expect((await findControllerPipeline(row.id))?.state).toBe("running");
  expect(pipelineControllerJobLanes()).toEqual([]);
});
