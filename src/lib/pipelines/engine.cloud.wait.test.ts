import { expect, test, patchPipeline, path, spyOn } from "./engine.fixture";
import { spawnSync } from "node:child_process";
import { pipelineStageRead } from "@/lib/mcp/compactAnswers";
import { StateSnapshotChangedError, injectStateWriteFaultForTests } from "@/lib/state/sqliteStateStore";
import { CLOUD_CODEX_TURN_LIMIT_MS, isCloudStageAttempt, type CloudTaskObservation } from "./cloudStage";
import { createHostedCloudStageClient } from "./cloudHostedClient";
import { HostedCloudError, HostedSessionTimeout } from "./cloudHostedErrors";
import { taskId, taskUrl, lane, attempt, fixture, step, submitted } from "./engine.cloud.fixture";

// #4773: a Codex Cloud turn that is still running is observed, not parked, and a
// failed read of it is retried on the same task.
const model = "gpt-6.1-sol";
const MINUTE = 60_000;
const after = (ms: number, base: string) => new Date(Date.parse(base) + ms).toISOString();

async function held() {
  const f = await fixture();
  const state = { answer: "pending" as CloudTaskObservation["state"], reads: 0, fault: null as null | ((signal: AbortSignal) => Promise<never> | void) };
  f.h.ports.cloudClient!.poll = async input => {
    state.reads++;
    expect(input.taskId).toBe(taskId);
    await state.fault?.(input.signal);
    return state.answer === "failed" ? { state: "failed", model, error: "Cloud environment setup failed" } : { state: state.answer, model };
  };
  await submitted(f.h);
  const receivedAt = f.h.ports.now();
  const stepAfter = async (ms: number) => { f.h.advanceWallClock(ms); await step(f.h); };
  /** Settle a completed answer: one pass reads it, the next applies the verdict. */
  const collect = async () => { state.answer = "completed"; state.fault = null; await stepAfter(2 * MINUTE); await step(f.h); };
  return { ...f, state, receivedAt, stepAfter, collect };
}
type Held = Awaited<ReturnType<typeof held>>;

function expectRunning(f: Held) {
  expect({ lane: lane().state, phase: attempt().cloud!.phase, error: attempt().error }).toEqual({ lane: "running", phase: "polling", error: null });
  expect(attempt().cloud!.taskId).toBe(taskId);
  expect(isCloudStageAttempt(attempt().cloud)).toBe(true);
  expect(f.submits).toHaveLength(1);
}
function expectPassed(f: Held) {
  expect({ state: attempt().state, error: attempt().error }).toEqual({ state: "passed", error: null });
  expect(attempt().n).toBe(1);
  expect(attempt().cloud!.taskId).toBe(taskId);
  expect(f.submits).toHaveLength(1);
  expect(f.h.spawnInputs).toHaveLength(0);
}
function expectParked(f: Held, reason: string) {
  expect(lane().state).toBe("needs_decision");
  expect(attempt().error).toContain(reason);
  expect(attempt().cloud!.taskId).toBe(taskId);
  expect(attempt().cloud!.fallback).toBeUndefined();
  expect(f.submits).toHaveLength(1);
  expect(f.h.spawnInputs).toHaveLength(0);
}

test("a turn that ends after thirty minutes settles without a park", async () => {
  const f = await held();
  for (const minutes of [31, 30, 60]) {
    await f.stepAfter(minutes * MINUTE);
    expectRunning(f);
  }
  await f.collect();
  expectPassed(f);
});

test("a turn that never ends parks at the observation limit and says the task may still run", async () => {
  const f = await held();
  // The limit is counted from the receipt and is durable.
  expect(attempt().cloud!.deadlineAt).toBe(after(CLOUD_CODEX_TURN_LIMIT_MS, f.receivedAt));
  await f.stepAfter(CLOUD_CODEX_TURN_LIMIT_MS - 1);
  expectRunning(f);
  await f.stepAfter(MINUTE);
  await step(f.h);
  expectParked(f, `the remote task ${taskId} may still be running`);
  expect(attempt().error).toContain(`observation limit at ${after(CLOUD_CODEX_TURN_LIMIT_MS, f.receivedAt)}`);
  const reads = f.state.reads;
  await f.stepAfter(MINUTE);
  expect(f.state.reads).toBe(reads);
  // A manual retry observes the same task for a full limit again.
  expect((await patchPipeline(lane().id, { action: "retry-stage" }, f.h.ports)).error).toBeUndefined();
  expect(attempt().cloud!.deadlineAt).toBe(after(CLOUD_CODEX_TURN_LIMIT_MS, f.h.ports.now()));
  await f.collect();
  expectPassed(f);
});

test("a turn that completed while nothing was reading it is collected past the limit", async () => {
  const f = await held();
  f.state.answer = "completed";
  await f.stepAfter(3 * CLOUD_CODEX_TURN_LIMIT_MS);
  await step(f.h);
  expectPassed(f);
});

test("a completion answered after the limit passed during the read is collected", async () => {
  const f = await held();
  f.state.answer = "completed";
  f.state.fault = () => { f.h.advanceWallClock(MINUTE); };
  await f.stepAfter(CLOUD_CODEX_TURN_LIMIT_MS - 1);
  await step(f.h);
  expectPassed(f);
});

test("a remote failure past the limit keeps its own reason", async () => {
  const f = await held();
  f.state.answer = "failed";
  await f.stepAfter(2 * CLOUD_CODEX_TURN_LIMIT_MS);
  await step(f.h);
  expectParked(f, "Cloud environment setup failed");
  expect(attempt().cloud!.failureConfirmed).toBe(true);
});

/** Record the 30 second deadlines as they are armed, so a case can expire the
 * one over its own read without waiting for it. */
function armedDeadlines() {
  const armed: (() => void)[] = [], realTimer = globalThis.setTimeout;
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, ms: number) => {
    if (ms === 30_000) armed.push(callback);
    return realTimer(callback, ms);
  }) as typeof setTimeout);
  return {
    /** Settles once the read's own signal has aborted. */
    expire: (signal: AbortSignal) => new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      while (!signal.aborted && armed.length) armed.pop()!();
    }),
    restore: () => timer.mockRestore(),
  };
}
type Deadlines = ReturnType<typeof armedDeadlines>;

const transients: [string, string, (f: Held, deadlines: Deadlines) => void][] = [
  ["handshake failed", "Codex Cloud handshake failed", f => { f.state.fault = () => { throw new HostedCloudError("Codex Cloud handshake failed", "unavailable"); }; }],
  ["session deadline", "Codex Cloud session deadline expired", f => { f.state.fault = () => { throw new HostedSessionTimeout(); }; }],
  ["aborted poll", "Codex Cloud operation timed out", (f, deadlines) => { f.state.fault = signal => deadlines.expire(signal); }],
  ["snapshot changed while reading", "controller snapshot changed", f => { f.state.fault = () => { throw new StateSnapshotChangedError(); }; }],
  ["snapshot changed at the checkpoint", "controller snapshot changed", f => { f.state.fault = () => {
    injectStateWriteFaultForTests({ site: "commit", collection: "pipelines", times: 1, error: new StateSnapshotChangedError() });
  }; }],
];

for (const [name, reason, inject] of transients) {
  test(`a transient failure is retried on the same task: ${name}`, async () => {
    const f = await held(), deadlines = armedDeadlines();
    try {
      inject(f, deadlines);
      await f.stepAfter(31 * MINUTE);
      expectRunning(f);
      expect(attempt().cloud).toMatchObject({ failures: 1, error: expect.stringContaining(reason) });
      expect(attempt().cloud!.nextPollAt).toBe(after(30_000, f.h.ports.now()));
      f.state.fault = null;
      injectStateWriteFaultForTests(null);
      await f.stepAfter(29_999);
      expect(f.state.reads).toBe(1);
      await f.stepAfter(1);
      expectRunning(f);
      expect(attempt().cloud!.failures).toBeUndefined();
      expect(attempt().cloud!.error).toBeUndefined();
      await f.collect();
      expectPassed(f);
    } finally { deadlines.restore(); injectStateWriteFaultForTests(null); }
  });

  test(`a persistent failure parks with its last reason: ${name}`, async () => {
    const f = await held(), deadlines = armedDeadlines();
    try {
      for (const [wait, reads] of [[MINUTE, 1], [30_000, 2], [119_999, 2], [1, 3]] as const) {
        inject(f, deadlines);
        await f.stepAfter(wait);
        expect(f.state.reads).toBe(reads);
      }
      injectStateWriteFaultForTests(null);
      await step(f.h);
      expectParked(f, reason);
      expect(attempt().cloud!.failures).toBe(3);
    } finally { deadlines.restore(); injectStateWriteFaultForTests(null); }
  });
}

test("failed reads separated by a successful one do not add up to a park", async () => {
  const f = await held();
  for (let round = 0; round < 5; round++) {
    f.state.fault = () => { throw new HostedCloudError("Codex Cloud handshake failed", "unavailable"); };
    await f.stepAfter(5 * MINUTE);
    expect(attempt().cloud!.failures).toBe(1);
    f.state.fault = null;
    await f.stepAfter(MINUTE);
    expectRunning(f);
  }
});

test("a moved store snapshot before the submission is dispatched retries it once", async () => {
  const f = await fixture();
  const resolve = f.h.ports.resolveProjectSpawn!;
  let refused = false;
  f.h.ports.resolveProjectSpawn = (engine, request) => {
    if (!refused && attempt()?.cloud?.phase === "submitting") { refused = true; throw new StateSnapshotChangedError(); }
    return resolve(engine, request);
  };
  for (let i = 0; i < 4 && !refused; i++) await step(f.h);
  expect(f.submits).toHaveLength(0);
  expect(attempt().cloud).toMatchObject({ phase: "reserved", taskId: null, failures: 1, submissionUnresolved: false });
  f.h.advanceWallClock(2_000);
  await submitted(f.h);
  expect(f.submits).toHaveLength(1);
  expect(attempt().n).toBe(1);
});

test("a moved store snapshot while saving the receipt keeps the task and submits nothing more", async () => {
  const f = await fixture();
  f.client.submit = async input => {
    f.submits.push(input);
    injectStateWriteFaultForTests({ site: "commit", collection: "pipelines", times: 1, error: new StateSnapshotChangedError() });
    return { taskId, taskUrl };
  };
  try {
    for (let i = 0; i < 4 && !f.submits.length; i++) await step(f.h);
    expect(attempt().cloud).toMatchObject({ phase: "polling", taskId, failures: 1, submissionUnresolved: false });
    expect(attempt().cloud!.deadlineAt).toBe(after(CLOUD_CODEX_TURN_LIMIT_MS, f.h.ports.now()));
    f.h.advanceWallClock(30_000);
    await step(f.h); await step(f.h);
    expect(attempt().state).toBe("passed");
    expect(f.submits).toHaveLength(1);
  } finally { injectStateWriteFaultForTests(null); }
});

/** A new controller process over the same state reads the held task once. */
function restartedRead(f: Held, answer: "pending" | "completed" | "unavailable") {
  const child = spawnSync(process.execPath, [path.join(process.cwd(), "src/lib/pipelines/fixtures/cloudStageRestart.ts"), lane().id,
    "held-read", f.h.ports.now(), answer], { env: { ...process.env, LLV_CLOUD_RESTART_PROBE: "1" }, encoding: "utf8" });
  expect({ status: child.status, error: child.stderr }).toMatchObject({ status: 0 });
  return JSON.parse(child.stdout) as { reads: number; submissions: number };
}

test("a restarted controller resumes observing from the durable record", async () => {
  const f = await held();
  const limit = attempt().cloud!.deadlineAt;
  f.h.advanceWallClock(45 * MINUTE);
  expect(restartedRead(f, "pending")).toEqual({ reads: 1, submissions: 0 });
  expectRunning(f);
  expect(attempt().cloud).toMatchObject({ deadlineAt: limit, observed: { state: "pending", at: f.h.ports.now() } });
  // The failure count and the backoff survive the process.
  for (const [failures, delay] of [[1, 30_000], [2, 120_000]] as const) {
    f.h.advanceWallClock(5 * MINUTE);
    expect(restartedRead(f, "unavailable")).toEqual({ reads: 1, submissions: 0 });
    expectRunning(f);
    expect(attempt().cloud!.failures).toBe(failures);
    expect(attempt().cloud!.nextPollAt).toBe(after(delay, f.h.ports.now()));
  }
  // Down past the limit: the new process still collects the finished turn.
  f.h.advanceWallClock(2 * CLOUD_CODEX_TURN_LIMIT_MS);
  expect(restartedRead(f, "completed")).toEqual({ reads: 1, submissions: 0 });
  expect(attempt().cloud).toMatchObject({ phase: "completed", taskId });
  await step(f.h);
  expectPassed(f);
});

test("the stage read tells a running turn from one that is not being read", async () => {
  const f = await held();
  const read = () => pipelineStageRead(lane(), "review").attempt as { remoteTurn?: unknown };
  const limitAt = attempt().cloud!.deadlineAt;
  expect(read().remoteTurn).toEqual({ state: null, readAt: null, limitAt });
  await f.stepAfter(MINUTE);
  const readAt = f.h.ports.now();
  expect(read().remoteTurn).toEqual({ state: "pending", readAt, limitAt });
  f.state.fault = () => { throw new HostedCloudError("Codex Cloud handshake failed", "unavailable"); };
  await f.stepAfter(MINUTE);
  // A failed read leaves the last answer and its time in place.
  expect(read().remoteTurn).toEqual({ state: "pending", readAt, limitAt });
  await f.collect();
  expect(read().remoteTurn).toBeUndefined();
});

test("a session that runs out of time while opening keeps its type for the retry", async () => {
  const deadlines = armedDeadlines();
  const client = createHostedCloudStageClient({
    authenticate: (_account, signal) => deadlines.expire(signal),
    socket: () => { throw new Error("authentication never finishes"); },
    fetch, uuid: () => "fixture",
  });
  try {
    await expect(client.poll({ taskId, environmentId: "env-fixture", branch: "lane", headSha: "a".repeat(40),
      account: { engine: "codex", accountId: "cloud-account", kind: "managed", home: path.resolve("fixture-account"),
        transcriptRoot: path.resolve("fixture-account"), env: { NODE_ENV: "test" } },
      signal: new AbortController().signal, assertCurrent: () => {} })).rejects.toBeInstanceOf(HostedSessionTimeout);
  } finally { deadlines.restore(); }
});
