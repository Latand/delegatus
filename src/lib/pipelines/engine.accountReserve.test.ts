import {
  expect, test, harness, create, tickPipelines, loadPipelines, savePipelines, usageLimitStage, ProjectAccountRefusedError,
  LIMITED_ACCOUNT, SPARE_ACCOUNT,
} from "./engine.fixture";

/* The operator's account reserve at the pipeline engine
   (docs/design/account-reserve.md): a launch it refuses parks with a
   structured hold and is admitted again once the reserve lifts; unpinned
   Codex work moves to the role's Claude equivalent; a pin the operator set
   passes the reserve and an agent's does not. Selection itself is the port. */

const HOUR = 3_600_000;
const WAKE_CAP = 6 * HOUR;
const REASON = `codex account ${LIMITED_ACCOUNT} is at 88% of its weekly window, into the 15% the operator keeps for its reset`;
type Engine = "claude" | "codex";

function refusal(engine: Engine, resetsAt: number | null, accountIds = [LIMITED_ACCOUNT, SPARE_ACCOUNT]) {
  return new ProjectAccountRefusedError({ kind: "exhausted", resetsAt, allowedAccountIds: accountIds,
    reserve: { accountIds, reason: REASON } }, engine, "viewer");
}

/** A lane whose launches the reserve refuses while `held` says so. */
async function reserveLane(options: { pin?: string; operatorLane?: boolean; liftInMs?: number | null; held?: (engine: Engine) => boolean } = {}) {
  const h = harness();
  const wakes: number[] = [];
  h.ports.scheduleTick = delayMs => { wakes.push(delayMs); };
  let lifted = false;
  const held = (engine: Engine) => !lifted && (options.held?.(engine) ?? true);
  let resetsAt: number | null = null;
  const resolutions: { requestedId?: string | null; reserveExempt?: boolean }[] = [];
  const launch = h.ports.spawnAgent;
  h.ports.spawnAgent = async (input, reserved) => {
    if (held(input.role.engine as Engine) && !(input.reserveExempt && input.requestedAccountId)) {
      h.spawnInputs.push(structuredClone(input));
      resetsAt = options.liftInMs === null ? null : Math.floor((Date.parse(h.ports.now()) + (options.liftInMs ?? 6 * HOUR)) / 1_000);
      throw refusal(input.role.engine as Engine, resetsAt, input.requestedAccountId ? [input.requestedAccountId] : undefined);
    }
    return launch(input, reserved);
  };
  h.ports.resolveProjectSpawn = (engine, request) => {
    resolutions.push({ requestedId: request.requestedId, reserveExempt: request.reserveExempt });
    if (held(engine as Engine) && !(request.reserveExempt && request.requestedId)) {
      return { kind: "exhausted", resetsAt, allowedAccountIds: [LIMITED_ACCOUNT, SPARE_ACCOUNT], reserve: { accountIds: [LIMITED_ACCOUNT, SPARE_ACCOUNT], reason: REASON } };
    }
    return { kind: "available", account: { engine, accountId: request.requestedId ?? SPARE_ACCOUNT, kind: "managed",
      home: process.env.LLV_STATE_DIR!, transcriptRoot: process.env.LLV_STATE_DIR!, env: { NODE_ENV: "test" } } };
  };
  const pipeline = await create(h.ports, usageLimitStage(options.pin) as never);
  if (options.operatorLane) {
    // The operator's pipeline form creates the lane with no creator conversation.
    const lane = loadPipelines()[0]!;
    lane.srcConversationId = null;
    lane.srcPath = null;
    savePipelines([lane]);
  }
  const tick = async (n = 3) => { for (let i = 0; i < n; i++) await tickPipelines([], h.ports); };
  return { h, id: pipeline.id, wakes, resolutions, tick, lift: () => { lifted = true; }, resetsAt: () => resetsAt };
}

const lane = () => loadPipelines()[0]!;
const attempts = () => lane().runs[0]!.attempts;

test.each([
  ["the daytime window opens", 6 * HOUR],
  ["the next local day starts", 22 * HOUR],
  ["the weekly reset arrives", 4 * 24 * HOUR],
])("a pinned stage the reserve parked is admitted again when %s, with a wake booked for the lift", async (_lift, liftInMs) => {
  const f = await reserveLane({ pin: LIMITED_ACCOUNT, liftInMs });
  await f.tick();
  const parked = lane();
  expect(parked.state).toBe("needs_decision");
  expect(parked.stateDetail).toContain("operator's reserve");
  expect(parked.stateDetail).toContain(REASON);
  // A pin is never moved to another engine: the lane waits for the reserve.
  expect(parked.stages[0]!.effectiveRole.engine).toBe("codex");
  expect(parked.graphEdits ?? []).toEqual([]);
  expect(attempts()).toHaveLength(1);
  expect(attempts()[0]).toMatchObject({ state: "needs_decision", accountReserveHold: { engine: "codex", resetsAt: f.resetsAt(), accountIds: [LIMITED_ACCOUNT] } });
  expect(f.wakes.some(wake => wake <= WAKE_CAP && wake >= Math.min(WAKE_CAP, liftInMs) - 10_000)).toBe(true);
  // While the reserve holds, ticks re-read selection and launch nothing.
  const launches = f.h.spawnInputs.length;
  await f.tick();
  expect(lane().state).toBe("needs_decision");
  expect(f.h.spawnInputs).toHaveLength(launches);
  // The agent's pin is refused at re-admission too: the request carries no exemption.
  expect(f.resolutions.at(-1)).toEqual({ requestedId: LIMITED_ACCOUNT, reserveExempt: undefined });
  f.lift();
  await f.tick();
  const resumed = lane();
  expect(resumed.state).toBe("running");
  expect(attempts()).toHaveLength(1);
  expect(attempts()[0]).toMatchObject({ state: "running", error: null, accountId: LIMITED_ACCOUNT });
  expect(attempts()[0]!.accountReserveHold).toBeUndefined();
  expect(f.h.spawnInputs.at(-1)).toMatchObject({ requestedAccountId: LIMITED_ACCOUNT, role: { engine: "codex" } });
});

test("unpinned Codex work held by the reserve moves to the role's Claude equivalent and launches there", async () => {
  const f = await reserveLane({ held: engine => engine === "codex" });
  await f.tick(4);
  const moved = lane();
  expect(moved.state).toBe("running");
  expect(moved.stages[0]!.effectiveRole.engine).toBe("claude");
  expect(moved.graphEdits?.at(-1)).toMatchObject({ action: "override-stage", stageId: "build", cause: "account-reserve",
    actor: { kind: "agent", role: "pipeline-controller" }, appliesFromAttempt: 2 });
  expect(moved.graphEdits?.at(-1)?.summary).toContain("because the operator's reserve holds every allowed Codex account");
  expect(attempts().map(item => [item.n, item.state, item.effectiveRole.engine])).toEqual([[1, "failed", "codex"], [2, "running", "claude"]]);
  expect(attempts()[0]!.error).toContain(REASON);
  expect(f.h.spawnInputs.map(input => input.role.engine)).toEqual(["codex", "claude"]);
});

test("Claude work held by the reserve parks with the reason; nothing moves it to another engine", async () => {
  const f = await reserveLane();
  // The move to Claude happens; the Claude launch is held as well and parks there.
  await f.tick(5);
  const parked = lane();
  expect(parked.state).toBe("needs_decision");
  expect(parked.stateDetail).toContain(REASON);
  expect(attempts().at(-1)).toMatchObject({ effectiveRole: { engine: "claude" }, accountReserveHold: { engine: "claude" } });
  expect(parked.graphEdits?.filter(edit => edit.cause === "account-reserve")).toHaveLength(1);
  f.lift();
  await f.tick();
  expect(lane().state).toBe("running");
  expect(attempts().at(-1)).toMatchObject({ state: "running", effectiveRole: { engine: "claude" } });
});

test("a move to Claude the role cannot make parks the Codex work with the reserve's reason and the move's failure", async () => {
  const f = await reserveLane();
  f.h.ports.roleLookup = () => null;
  await f.tick();
  const parked = lane();
  expect(parked.state).toBe("needs_decision");
  expect(parked.stateDetail).toContain(REASON);
  expect(parked.stateDetail).toContain("moving it to Claude failed");
  expect(parked.stages[0]!.effectiveRole.engine).toBe("codex");
  expect(attempts()[0]).toMatchObject({ accountReserveHold: { engine: "codex" } });
});

test("a stage pin the operator set passes the reserve; the same pin from an agent's lane is refused", async () => {
  const operator = await reserveLane({ pin: LIMITED_ACCOUNT, operatorLane: true });
  await operator.tick();
  expect(lane().state).toBe("running");
  expect(operator.h.spawnInputs.at(-1)).toMatchObject({ requestedAccountId: LIMITED_ACCOUNT, reserveExempt: true });
  const agent = await reserveLane({ pin: LIMITED_ACCOUNT });
  await agent.tick();
  expect(lane().state).toBe("needs_decision");
  expect(agent.h.spawnInputs.at(-1)!.reserveExempt).toBeUndefined();
  // An operator override of the agent's pin makes it the operator's.
  const edited = lane();
  edited.graphEdits = [{ seq: 1, at: new Date(Date.parse(agent.h.ports.now()) + 1_000).toISOString(), actor: { kind: "operator" },
    action: "override-stage", stageId: "build", pipelineState: "needs_decision", effect: "applied", appliesFromAttempt: 1,
    accountOverride: LIMITED_ACCOUNT, summary: "pinned build to an account" }];
  savePipelines([edited]);
  await agent.tick();
  expect(lane().state).toBe("running");
  expect(agent.resolutions.some(item => item.requestedId === LIMITED_ACCOUNT && item.reserveExempt === true)).toBe(true);
});

test("Claude work already running on an account waits out the reserve and returns to that account only", async () => {
  const f = await reserveLane();
  await f.tick(5);
  const parked = lane();
  expect(parked.runs[0]!.attempts.at(-1)).toMatchObject({ state: "needs_decision", accountReserveHold: { engine: "claude" } });
  // The relaunch of a cut attempt names the account its predecessor ran on.
  parked.runs[0]!.attempts.at(-1)!.claudeAccountKept = LIMITED_ACCOUNT;
  savePipelines([parked]);
  const launches = f.h.spawnInputs.length;
  await f.tick();
  expect(f.h.spawnInputs).toHaveLength(launches);
  expect(f.resolutions.at(-1)!.requestedId).toBe(LIMITED_ACCOUNT);
  f.lift();
  await f.tick();
  expect(lane().state).toBe("running");
  expect(f.h.spawnInputs.slice(launches).map(input => [input.role.engine, input.requestedAccountId])).toEqual([["claude", LIMITED_ACCOUNT]]);
});
