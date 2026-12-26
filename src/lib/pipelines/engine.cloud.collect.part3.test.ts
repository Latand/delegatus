import { expect, test, LIMITED_ACCOUNT } from "./engine.fixture";
import { HostedCloudError, HostedSessionTimeout } from "./cloudHostedErrors";
import { CLOUD_CODEX_TURN_LIMIT_MS, CLOUD_SAVE_WINDOW_MS } from "./cloudStage";
import { CONTAINER_TASK, type ContainerState } from "./fixtures/cloudContainer";
import { lane, attempt, step } from "./engine.cloud.fixture";
import { builderLane, type Lane, stepAfter, untilParked, finish, act, expectSavedOnly, expectCommitted, restarted, parkStillRunning } from "./engine.cloud.collect.fixture";

// #4797: failed exports, restarts, the parked lane's watcher and leaving the cloud.

test.each([
  ["the transport drops it", (state: ContainerState, on: boolean) => { state.dropCommands = on; }],
  ["the container's own command deadline cuts it", (state: ContainerState, on: boolean) => { state.timeoutCommands = on; }],
])("a finished turn whose export fails because %s keeps the lane running and is saved once", async (_name, outage) => {
  const f = await builderLane();
  try {
    outage(f.container.state, true);
    for (let i = 0; i < 6; i++) await stepAfter(f, 600_000);
    // Six failed exports in: the turn did not fail, so the lane is not parked.
    expect(lane().state).toBe("running");
    expect(attempt().cloud).toMatchObject({ phase: "polling", result: { verdict: { status: "pass" } }, save: { completed: true } });
    expect(attempt().cloud!.save!.failures).toBeGreaterThanOrEqual(5);
    expect(attempt().cloud?.save?.ended).toBeUndefined();
    expect(attempt().error).toBeNull();
    expect(lane().stateDetail).toContain("Codex Cloud turn finished; saving its diff");
    // Nothing is asked of the provider before the backoff elapses.
    const commands = f.container.calls.commands;
    await stepAfter(f, 1_000);
    expect(f.container.calls.commands).toBe(commands);
    // Well past the stage wait limit, the export succeeds and the stage completes on its own.
    outage(f.container.state, false);
    await stepAfter(f, 2 * CLOUD_CODEX_TURN_LIMIT_MS);
    await finish(f);
    await expectCommitted(f);
    expect(lane().stateDetail ?? "").not.toContain("saving its diff");
  } finally { await f.cleanup(); }
}, 120_000);

test("an export outage that outlasts the window parks with the task named", async () => {
  const f = await builderLane({ dropCommands: true });
  try {
    await stepAfter(f, 5_000); await stepAfter(f, 5_000);
    expect(lane().state).toBe("running");
    await stepAfter(f, CLOUD_SAVE_WINDOW_MS + 2 * CLOUD_CODEX_TURN_LIMIT_MS);
    expect(lane().state).toBe("needs_decision");
    expect(attempt().error).toContain(`Codex Cloud task ${CONTAINER_TASK}: no diff of the finished turn was saved`);
  } finally { await f.cleanup(); }
}, 120_000);

test("a parked lane's watcher saves the finished turn after a restart", async () => {
  const f = await builderLane({ status: "inProgress" });
  try {
    await parkStillRunning(f);
    f.h.advanceWallClock(600_000);
    expect(restarted(f, false)).toEqual({ state: "needs_decision", exports: 1 });
    await expectSavedOnly(f);
    expect(restarted(f, false)).toEqual({ state: "needs_decision", exports: 0 });
  } finally { await f.cleanup(); }
}, 120_000);

test("a turn that finished while Delegatus was down past the limit is collected on restart", async () => {
  const f = await builderLane({ status: "inProgress" });
  try {
    f.h.advanceWallClock(10 * CLOUD_CODEX_TURN_LIMIT_MS);
    // One pass in the new process reads the turn and saves it; publication needs this process's forge fake.
    expect(restarted(f, false, 1)).toEqual({ state: "running", exports: 1 });
    expect(attempt().cloud).toMatchObject({ phase: "completed", patch: { digest: expect.any(String) } });
    await finish(f);
    await expectCommitted(f);
    expect(attempt().n).toBe(1);
  } finally { await f.cleanup(); }
}, 120_000);

test("the offline give-up count survives restarts", async () => {
  const f = await builderLane({ status: "inProgress" });
  try {
    await parkStillRunning(f);
    f.h.advanceWallClock(600_000);
    for (const failures of [1, 2, 3, 4, 5]) {
      expect(restarted(f, true)).toEqual({ state: "needs_decision", exports: 1 });
      expect(attempt().cloud?.save).toMatchObject({ failures, offline: failures });
      f.h.advanceWallClock(600_000);
    }
    expect(attempt().cloud?.save?.ended).toContain(CONTAINER_TASK);
    expect(restarted(f, true)).toEqual({ state: "needs_decision", exports: 0 });
  } finally { await f.cleanup(); }
}, 120_000);

test.each(["refusal", "session"] as const)("outage backoff does not spend the refusal budget across restart (%s)", async mode => {
  const f = await builderLane();
  try {
    f.h.ports.cloudClient!.readDiff = async () => {
      if (mode === "session") throw new HostedSessionTimeout();
      throw new HostedCloudError("outage", "unavailable");
    };
    for (let i = 0; i < 4; i++) await stepAfter(f, 600_000);
    expect(attempt().cloud?.save?.failures).toBe(4);
    f.h.advanceWallClock(600_000);
    expect(restarted(f, mode, 1).exports).toBe(1);
    expect(attempt().cloud?.save?.ended).toBeUndefined();
    expect(attempt().cloud?.save?.failures).toBe(5);
    if (mode === "refusal") {
      for (let count = 2; count <= 5; count++) {
        f.h.advanceWallClock(600_000);
        expect(restarted(f, mode, 1).exports).toBe(1);
        if (count < 5) expect(attempt().cloud?.save?.ended).toBeUndefined();
      }
      expect(attempt().cloud?.save?.ended).toContain("export refused");
      await step(f.h);
      expect(lane().state).toBe("needs_decision");
    } else {
      f.h.ports.cloudClient!.readDiff = f.container.reads.readDiff;
      await stepAfter(f, 600_000);
      await finish(f);
      await expectCommitted(f);
    }
  } finally { await f.cleanup(); }
}, 120_000);

test("a late fifth offline refusal survives the held poll deadline after restart", async () => {
  const f = await builderLane({ offline: true });
  try {
    await act(f, { action: "pause" });
    for (let i = 0; i < 4; i++) await stepAfter(f, 600_000);
    expect(attempt().cloud?.save?.offline).toBe(4);
    f.h.advanceWallClock(600_000);
    expect(restarted(f, "late", 1).exports).toBe(1);
    expect(attempt().cloud?.save).toMatchObject({ offline: 5, ended: expect.stringContaining("offline") });
    f.h.advanceWallClock(600_000);
    expect(restarted(f, false).exports).toBe(0);
  } finally { await f.cleanup(); }
}, 120_000);

test("timeouts before an offline refusal do not count towards giving up", async () => {
  const f = await builderLane({ timeoutCommands: true });
  try {
    for (let i = 0; i < 5; i++) await stepAfter(f, 600_000);
    expect(attempt().cloud!.save!.failures).toBeGreaterThanOrEqual(5);
    f.container.state.offline = true;
    await stepAfter(f, 600_000);
    expect(attempt().cloud?.save).toMatchObject({ offline: 1 });
    expect(attempt().cloud?.save?.ended).toBeUndefined();
    expect(lane().state).toBe("running");
    f.container.state.offline = false; f.container.state.timeoutCommands = false;
    await stepAfter(f, 600_000);
    await finish(f);
    await expectCommitted(f);
  } finally { await f.cleanup(); }
}, 120_000);

test.each([
  ["a lane past the observation window", async (f: Lane) => { f.h.advanceWallClock(CLOUD_SAVE_WINDOW_MS); }],
  ["an account that left the project", async (f: Lane) => { f.h.ports.allowedAccountIds = () => []; }],
  ["a closed lane", async (f: Lane) => { await act(f, { action: "close" }); }],
] as const)("%s is not polled", async (_name, change) => {
  const f = await builderLane({ status: "inProgress" });
  try {
    await parkStillRunning(f);
    await change(f);
    f.container.state.status = "completed";
    const polls = f.container.calls.polls;
    await stepAfter(f, 60_000); await stepAfter(f, 60_000);
    expect(f.container.calls).toMatchObject({ exports: 0, polls });
    expect(attempt().cloud?.patch).toBeUndefined();
  } finally { await f.cleanup(); }
}, 120_000);

test.each(["available", "removed", "exhausted"])("override-stage to local replaces a cloud-only attempt once (old account %s)", async status => {
  const f = await builderLane({ offline: true });
  try {
    await untilParked(f);
    const { activeWorkers, releaseWorker } = await import("@/lib/state/workerSlots");
    if (status === "removed") {
      // A Viewer upgraded while this task was running has no historical grant.
      const { savePipelines } = await import("./store");
      const { adoptCloudWorkers } = await import("@/lib/runtime/workerCustody");
      const record = lane();
      const legacy = record.runs[0]!.attempts[0]!;
      await releaseWorker(legacy.workerGrant!.id, "verified-exit");
      delete legacy.workerGrant;
      savePipelines([record]);
      await adoptCloudWorkers(() => {});
    }
    const original = activeWorkers()[0]!;
    expect(original).toMatchObject({ kind: "cloud", dispatched: 1 });
    const old = attempt().accountId!;
    f.h.ports.allowedAccountIds = () => status === "removed" ? [LIMITED_ACCOUNT] : [old, LIMITED_ACCOUNT];
    f.h.ports.accountExhausted = (_engine, id) => status === "exhausted" && id === old;
    await act(f, { action: "override-stage", stageId: "build", runtime: "local" });
    await act(f, { action: "retry-stage" });
    f.container.state.offline = false;
    const calls = { ...f.container.calls };
    await stepAfter(f, 600_000); await stepAfter(f, 600_000);
    const [first, second] = lane().runs[0]!.attempts;
    expect(lane().runs[0]!.attempts).toHaveLength(2);
    expect(second?.n).toBe(2);
    expect(second?.accountId).toBe(LIMITED_ACCOUNT);
    expect(first!.suspension).toBeUndefined();
    expect(second?.definition?.runtime).toBe("local");
    expect(second?.cloud).toBeUndefined();
    expect(second?.workerGrant).toMatchObject({ kind: "local", replaces: original.grant_id, after: 1 });
    expect(await releaseWorker(original.grant_id, "verified-exit")).toBeFalse();
    expect(activeWorkers()).toMatchObject([{ grant_id: second!.workerGrant!.id, binding: second!.launchId }]);
    expect(f.h.spawnInputs).toHaveLength(1);
    // The old task is recorded, kept and never read again.
    expect(first!.cloud).toMatchObject({ taskId: CONTAINER_TASK, submissionAbandoned: { reason: expect.stringContaining(CONTAINER_TASK) } });
    expect(first!.cloud?.patch).toBeUndefined();
    expect(f.container.calls).toEqual(calls);
    expect(f.submits).toHaveLength(1);
  } finally { await f.cleanup(); }
}, 120_000);
