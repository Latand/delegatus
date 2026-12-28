import { expect, test, path, savePipelines, tickPipelines } from "./engine.fixture";
import { spawnSync } from "node:child_process";
import { until } from "./fixtures/ownedStageControl";
import { tickPipelinesController } from "./controllerPass";
import { loadPipelines, withPipelineMutation } from "./store";
import { PIPELINE_CONTROLLER_MAX_JOBS, settlePipelineControllerJobs, startPipelineControllerJob, waitForPipelineControllerJob } from "./controllerJobs";
import { HostedCloudError } from "./cloudHostedErrors";
import { isCloudStageAttempt } from "./cloudStage";
import { lane, attempt, fixture, submitted } from "./engine.cloud.fixture";
import { builder, builderLane, type Lane, stepAfter, finish, act, expectSavedOnly, expectCommitted, concurrentBuilders, restarted } from "./engine.cloud.collect.fixture";

// #4797: export slots and a writer holding the store while a diff is saved.

for (const state of ["paused", "running"] as const) {
  test.each(["backoff", "restart", "withdrawal"] as const)(`a real writer holds the prepared ${state} receipt through %s`, async mode => {
    const f = await builderLane();
    const execute = f.h.ports.exec;
    const held = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let writer: Promise<void> | undefined, applications = 0;
    f.h.ports.exec = async (command, args, cwd, env, options) => {
      const result = await execute(command, args, cwd, env, options);
      if (args[0] === "apply" && args[1] === "--index") applications++;
      if (args[0] === "write-tree" && env?.GIT_INDEX_FILE && !writer) {
        f.container.state.offline = true;
        writer = withPipelineMutation(async (rows, persist) => {
          held.resolve();
          if (mode === "restart") await until(release.promise, 10_000);
          else await Bun.sleep(350);
          if (mode === "withdrawal") {
            rows[0]!.runs[0]!.attempts[0]!.cloud!.submissionAbandoned = { at: f.h.ports.now(), reason: "withdrawn" };
            await persist(rows);
          }
        });
        await until(held.promise);
      }
      return result;
    };
    try {
      if (state === "paused") await act(f, { action: "pause" });
      await stepAfter(f, 5_000);
      expect(writer).toBeDefined();
      release.resolve();
      await writer;
      expect(f.container.calls.exports).toBe(1);
      if (mode === "withdrawal") {
        expect(attempt().cloud?.patch).toBeUndefined();
        expect(attempt().cloud?.submissionAbandoned?.reason).toBe("withdrawn");
        expect(applications).toBe(0);
        return;
      }
      if (mode === "restart") {
        expect(attempt().cloud?.patch).toBeUndefined();
        f.h.advanceWallClock(600_000);
        expect(restarted(f, true, 1)).toEqual({ state, exports: 0 });
      }
      await expectSavedOnly(f);
      if (state === "paused") await act(f, { action: "resume" });
      await finish(f);
      await expectCommitted(f);
      expect(applications).toBe(1);
      expect(f.container.calls.exports).toBe(1);
    } finally { release.resolve(); await writer; await f.cleanup(); }
  }, 120_000);
}

test("four simultaneous paused completions export on the first pass under a real writer", async () => {
  const { h, client, held } = await concurrentBuilders(true);
  const ready = Promise.withResolvers<void>(), answer = Promise.withResolvers<void>();
  const polls = new Set<string>(), exports: string[] = [];
  client.poll = async ({ taskId }) => {
    polls.add(taskId);
    if (polls.size === held.length) ready.resolve();
    await answer.promise;
    return { state: "completed", model: null };
  };
  client.readDiff = async ({ taskId }) => { exports.push(taskId); return ""; };
  savePipelines(held);
  try {
    await tickPipelinesController([], h.ports);
    await until(ready.promise, 10_000);
    await withPipelineMutation(async () => {
      answer.resolve();
      await Bun.sleep(350);
    });
    await settlePipelineControllerJobs();
    expect(exports.sort()).toEqual(held.map(row => row.id));
    for (const row of loadPipelines()) {
      expect(row.state).toBe("paused");
      expect(row.runs[0]!.attempts[0]!.cloud).toMatchObject({
        observed: { state: "completed" }, patch: { digest: expect.any(String) },
      });
    }
  } finally { answer.resolve(); await settlePipelineControllerJobs(); }
}, 60_000);

test.each(["paused", "running"] as const)("four %s exports leave six running lanes able to poll", async state => {
  const { h, client, held, running } = await concurrentBuilders(state === "paused");
  const ready = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const polls = new Set<string>(), exports: string[] = [];
  client.poll = async ({ taskId }) => {
    if (held.some(row => row.id === taskId)) return { state: "completed", model: null };
    polls.add(taskId);
    // A fifth completed turn must wait for the same pool in either mode.
    return { state: taskId === running[0]!.id ? "completed" : "pending", model: null };
  };
  client.readDiff = async ({ taskId }) => {
    exports.push(taskId);
    if (exports.length === held.length) ready.resolve();
    if (held.some(row => row.id === taskId)) await release.promise;
    return "";
  };
  try {
    savePipelines(held);
    await tickPipelinesController([], h.ports);
    await until(ready.promise, 10_000);
    savePipelines([...loadPipelines(), ...running]);
    for (let pass = 0; pass < 7 && polls.size < running.length; pass++) {
      await tickPipelinesController([], h.ports);
      await Promise.all(running.map(row => waitForPipelineControllerJob(row.id, "settlement")));
    }
    expect([...polls].sort()).toEqual(running.map(row => row.id));
    expect(exports.sort()).toEqual(held.map(row => row.id));
    release.resolve();
    await settlePipelineControllerJobs();
    h.advanceWallClock(30_000);
    for (let pass = 0; pass < 7 && !exports.includes(running[0]!.id); pass++) {
      await tickPipelinesController([], h.ports);
      await settlePipelineControllerJobs();
    }
    expect(exports).toContain(running[0]!.id);
  } finally { release.resolve(); await settlePipelineControllerJobs(); }
}, 60_000);

// A finished turn that finds all four export slots taken keeps the answer it
// read and waits, instead of asking the provider again on every pass.

/** Take export slots with jobs that only this test releases. While they are
 * held, a pass awaits the lane's own job: settling every job would never end. */
function holdExportSlots() {
  const held = Promise.withResolvers<void>();
  const ids = Array.from({ length: PIPELINE_CONTROLLER_MAX_JOBS }, (_, slot) => "held-export-" + slot);
  for (const id of ids) expect(startPipelineControllerJob(id, () => held.promise, async () => "held", "cloud-export")).toBe(true);
  return async () => {
    held.resolve();
    await Promise.all(ids.map(id => waitForPipelineControllerJob(id, "cloud-export")));
  };
}
async function lanePass(h: Lane["h"]) {
  await tickPipelines([], h.ports);
  await waitForPipelineControllerJob(lane().id, "settlement");
}

test("a finished turn waiting behind four exports is read once and collected when a slot frees", async () => {
  const { h, client, held, running } = await concurrentBuilders(false);
  const waiting = running[0]!;
  const ready = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const reads: string[] = [], exports: string[] = [];
  client.poll = async ({ taskId }) => { reads.push(taskId); return { state: "completed", model: null }; };
  client.readDiff = async ({ taskId }) => {
    exports.push(taskId);
    if (exports.length === held.length) ready.resolve();
    if (taskId !== waiting.id) await release.promise;
    return "";
  };
  const readsOfWaiting = () => reads.filter(id => id === waiting.id).length;
  const cloud = () => loadPipelines().find(row => row.id === waiting.id)!.runs[0]!.attempts[0]!.cloud!;
  const pass = async () => {
    await tickPipelinesController([], h.ports);
    await waitForPipelineControllerJob(waiting.id, "settlement");
  };
  try {
    savePipelines(held);
    await tickPipelinesController([], h.ports);
    await until(ready.promise, 10_000);
    savePipelines([...loadPipelines(), waiting]);
    for (let i = 0; i < 10; i++) await pass();
    expect(readsOfWaiting()).toBe(1);
    expect(cloud()).toMatchObject({ phase: "polling", observed: { state: "completed" } });
    expect(isCloudStageAttempt(cloud())).toBe(true);
    expect(exports).not.toContain(waiting.id);
    release.resolve();
    await settlePipelineControllerJobs();
    // No time passes: a freed slot is enough.
    for (let i = 0; i < 3 && !exports.includes(waiting.id); i++) await pass();
    await settlePipelineControllerJobs();
    expect(exports).toContain(waiting.id);
    expect(readsOfWaiting()).toBe(2);
    expect(cloud()).toMatchObject({ patch: { digest: expect.any(String) } });
  } finally { release.resolve(); await settlePipelineControllerJobs(); }
}, 60_000);

test("an answered read that has to wait clears earlier failed reads, and a failed read frees its slot", async () => {
  const { h, client } = await fixture({ stages: [builder] as never });
  await submitted(h);
  let answer: "completed" | "unavailable" = "unavailable", reads = 0;
  const exports: string[] = [];
  client.poll = async () => {
    reads++;
    if (answer === "unavailable") throw new HostedCloudError("Codex Cloud handshake failed", "unavailable");
    return { state: "completed", model: null };
  };
  client.readDiff = async ({ taskId }) => { exports.push(taskId); return ""; };
  let free = holdExportSlots();
  try {
    await lanePass(h);
    h.advanceWallClock(30_000);
    await lanePass(h);
    expect(attempt().cloud!.failures).toBe(2);
    answer = "completed";
    h.advanceWallClock(120_000);
    await lanePass(h);
    expect({ state: lane().state, reads }).toEqual({ state: "running", reads: 3 });
    expect(attempt().cloud).toMatchObject({ phase: "polling", observed: { state: "completed" } });
    expect(attempt().cloud!.failures).toBeUndefined();
    expect(attempt().cloud!.error).toBeUndefined();

    // The read that takes the freed slot fails: it is retried, not parked.
    await free();
    answer = "unavailable";
    await lanePass(h);
    expect({ state: lane().state, failures: attempt().cloud!.failures, reads }).toEqual({ state: "running", failures: 1, reads: 4 });
    free = holdExportSlots();
    await free();
    answer = "completed";
    h.advanceWallClock(30_000);
    await lanePass(h);
    expect(exports).toHaveLength(1);
    expect(reads).toBe(5);
  } finally { await free(); await settlePipelineControllerJobs(); }
}, 60_000);

/** The same wait in a new process, which holds four exports and then frees them. */
function slotWaitRestart(f: Lane) {
  const probe = path.join(process.cwd(), "src/lib/pipelines/fixtures/cloudExportSlotRestart.ts");
  const child = spawnSync(process.execPath, [probe, lane().id, f.h.ports.now(), f.checkout],
    { env: { ...process.env, LLV_CLOUD_RESTART_PROBE: "1" }, encoding: "utf8" });
  expect({ status: child.status, error: child.stderr }).toMatchObject({ status: 0 });
  return JSON.parse(child.stdout) as Record<"whileHeld" | "released", { polls: number; exports: number }>;
}

test("a restart during the slot wait reads nothing until a slot is free and loses nothing", async () => {
  const f = await builderLane();
  const free = holdExportSlots();
  try {
    for (let i = 0; i < 3; i++) await lanePass(f.h);
    expect(f.container.calls).toMatchObject({ polls: 1, exports: 0 });
    expect(slotWaitRestart(f)).toEqual({ whileHeld: { polls: 0, exports: 0 }, released: { polls: 1, exports: 1 } });
    await free();
    expect(attempt().cloud).toMatchObject({ phase: "completed", patch: { digest: expect.any(String) } });
    await finish(f);
    await expectCommitted(f);
    expect(attempt().n).toBe(1);
    expect(f.container.calls.exports).toBe(0);
  } finally { await free(); await f.cleanup(); }
}, 120_000);

test.each(["pause", "close", "override-stage"] as const)("%s during the slot wait takes effect", async action => {
  const f = await builderLane();
  const free = holdExportSlots();
  try {
    for (let i = 0; i < 2; i++) await lanePass(f.h);
    expect(attempt().cloud!.observed!.state).toBe("completed");
    await act(f, action === "override-stage" ? { action, stageId: "build", runtime: "local" } : { action });
    for (let i = 0; i < 3; i++) await lanePass(f.h);
    if (action === "pause") {
      // The paused lane's watcher exports under the same four slots, so it waits
      // too, without a read, and saves the diff once one is free.
      expect(lane().state).toBe("paused");
      expect(f.container.calls).toMatchObject({ polls: 1, exports: 0 });
      await free();
      await lanePass(f.h);
      await waitForPipelineControllerJob(lane().id, "cloud-export");
      await expectSavedOnly(f);
      await act(f, { action: "resume" });
      await finish(f);
      await expectCommitted(f);
      expect(f.container.calls.exports).toBe(1);
    } else if (action === "close") {
      expect(lane().state).toBe("closed");
      await free();
      await stepAfter(f, 60_000);
      expect(f.container.calls).toMatchObject({ polls: 1, exports: 0 });
      expect(attempt().cloud!.patch).toBeUndefined();
    } else {
      // The edit is for a later attempt. This one still waits, then collects its cloud turn.
      expect(f.container.calls).toMatchObject({ polls: 1, exports: 0 });
      await free();
      await finish(f);
      await expectCommitted(f);
      expect(lane().runs[0]!.attempts).toHaveLength(1);
      expect(f.h.spawnInputs).toHaveLength(0);
    }
  } finally { await free(); await f.cleanup(); }
}, 120_000);
