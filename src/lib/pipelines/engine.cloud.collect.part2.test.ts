import { expect, test, savePipelines } from "./engine.fixture";
import { until } from "./fixtures/ownedStageControl";
import { tickPipelinesController } from "./controllerPass";
import { loadPipelines, withPipelineMutation } from "./store";
import { settlePipelineControllerJobs, waitForPipelineControllerJob } from "./controllerJobs";
import { attempt } from "./engine.cloud.fixture";
import { builderLane, stepAfter, finish, act, expectSavedOnly, expectCommitted, concurrentBuilders, restarted } from "./engine.cloud.collect.fixture";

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
