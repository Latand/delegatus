import { expect, test, harness, create, tickPipelines, loadPipelines, savePipelines, patchPipeline } from "./engine.fixture";
import { selectProjectAccount } from "@/lib/accounts/projectSelection";
import { ProjectAccountRefusedError } from "@/lib/accounts/manager";

test("a stage pinned to an account the operator hid parks with that reason and waits until it is reassigned", async () => {
  const { loadTasks, saveTasks } = await import("@/lib/tasks/store");
  const h = harness();
  const accounts = [{ id: "account-hidden", authPresent: true }, { id: "account-live", authPresent: true }];
  h.ports.allowedAccountIds = () => null;
  const spawn = h.ports.spawnAgent;
  /* The real rule decides: the hidden account is named, so it is refused, never substituted. */
  h.ports.spawnAgent = async (input, reserved) => {
    const engine = input.role.engine === "codex" ? "codex" : "claude";
    const selected = selectProjectAccount({ project: input.project, engine, requestedId: input.requestedAccountId, accounts,
      observations: [], bindings: [], inactiveIds: ["account-hidden"] });
    if (selected.kind !== "available") throw new ProjectAccountRefusedError(selected, engine, input.project);
    return spawn(input, reserved);
  };
  const lane = await create(h.ports, [{ id: "build", kind: "run", role: { roleId: "builder" }, account: "account-hidden", prompt: "Build", next: null }] as never);
  savePipelines([{ ...loadPipelines()[0]!, taskIds: ["hidden-account-task"] }]);
  saveTasks([{ id: "hidden-account-task", project: lane.project!, text: "Build the change", status: "assigned", placement: "unplaced", assignments: [], createdAt: lane.createdAt, updatedAt: lane.createdAt }]);
  const launchesBefore = h.spawnInputs.length;

  /* Provisioning settles over a few passes; the park is the first stop after it. */
  for (let tick = 0; tick < 12 && loadPipelines()[0]!.state !== "needs_decision"; tick++) {
    h.advanceWallClock(30_000);
    await tickPipelines([], h.ports);
  }
  let current = loadPipelines()[0]!;
  expect(current.state).toBe("needs_decision");
  expect(current.stateDetail).toMatch(/^account hidden: (claude|codex) account account-hidden is hidden by the operator/);
  expect(loadTasks().find(task => task.id === "hidden-account-task")?.note?.text).toBe("Акаунт схований — перепризначте етап.");
  expect(h.spawnInputs).toHaveLength(launchesBefore);

  /* Time passing, resets and further ticks re-admit nothing. */
  for (let tick = 0; tick < 6; tick++) {
    h.advanceWallClock(30 * 60_000);
    await tickPipelines([], h.ports);
  }
  current = loadPipelines()[0]!;
  expect(current.state).toBe("needs_decision");
  expect(h.spawnInputs).toHaveLength(launchesBefore);

  /* The operator reassigns the stage; the retry launches on the new account. */
  expect((await patchPipeline(lane.id, { action: "override-stage", stageId: "build", account: "account-live" }, h.ports)).error).toBeUndefined();
  expect((await patchPipeline(lane.id, { action: "retry-stage" }, h.ports)).error).toBeUndefined();
  for (let tick = 0; tick < 12 && h.spawnInputs.length === launchesBefore; tick++) {
    h.advanceWallClock(30_000);
    await tickPipelines([], h.ports);
  }
  expect(h.spawnInputs.length).toBeGreaterThan(launchesBefore);
  expect(h.spawnInputs.at(-1)?.requestedAccountId).toBe("account-live");
});
