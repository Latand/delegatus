/* Operator decision, 2026-12-19: a Claude stage never moves to another Claude
   account by itself. It waits on its own account and the operator is asked
   once per stuck attempt; a person's override still moves it. Codex recovery
   is covered, unchanged, by the provider recovery suites. */
import { readClaudeAccountDecisions } from "@/lib/accounts/claudeAccountDecisions";
import { expect, test, tickPipelines, loadPipelines, patchPipeline, LIMITED_ACCOUNT, SPARE_ACCOUNT,
  providerRecoveryHarness, parkedAccountHarness } from "./engine.fixture";

const decisionsFor = (pipelineId: string) => readClaudeAccountDecisions()
  .filter(row => row.work.kind === "stage" && row.work.pipelineId === pipelineId);

const accountFor = (accountId: string) => ({ engine: "claude" as const, accountId, kind: "managed" as const,
  home: "/account", transcriptRoot: "/account/sessions", env: { NODE_ENV: "test" as const } });

test("a Claude stage cut by a limit waits on its own account with one form while a spare account has room", async () => {
  const f = await providerRecoveryHarness("claude", "rate_limit", "You've hit your weekly limit", 3600_000);
  const requested: Array<string | null | undefined> = [];
  f.h.ports.allowedAccountIds = () => [LIMITED_ACCOUNT, SPARE_ACCOUNT];
  // The spare has room: before the decision the recovery moved the stage there.
  f.h.ports.resolveProjectSpawn = (_engine, request) => {
    requested.push(request.requestedId);
    return { kind: "available", account: accountFor(request.requestedId ?? SPARE_ACCOUNT) };
  };
  for (let tick = 0; tick < 4; tick++) {
    await tickPipelines([], f.h.ports);
    f.advance(60_000);
  }
  const lane = loadPipelines()[0]!;
  expect(lane.runs[0]!.attempts).toHaveLength(1);
  expect(f.h.spawnInputs).toHaveLength(1);
  expect(lane.state).toBe("running");
  expect(lane.stateDetail).toContain("«account A»");
  expect(lane.stateDetail).toContain("чекає");
  const rows = decisionsFor(lane.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ accountId: LIMITED_ACCOUNT, problem: "limit", resetsAt: f.resetsAt, state: "requested",
    work: { kind: "stage", pipelineId: lane.id, stageId: lane.stages[0]!.id, attempt: 1 } });

  // After the reset the same stage continues on the same account.
  f.advance(3600_000);
  await tickPipelines([], f.h.ports);
  await tickPipelines([], f.h.ports);
  const after = loadPipelines()[0]!;
  const launched = f.h.spawnInputs.slice(1).map(input => input.requestedAccountId);
  expect(launched.every(id => id === LIMITED_ACCOUNT)).toBe(true);
  expect(f.sends.length + launched.length).toBeGreaterThan(0);
  expect(after.runs[0]!.attempts.every(attempt => attempt.accountId === null || attempt.accountId === LIMITED_ACCOUNT)).toBe(true);
  expect(decisionsFor(lane.id)).toHaveLength(1);
});

test("a Claude stage whose sign-in failed parks on its account with a form; a newly allowed account does not take it", async () => {
  const f = await parkedAccountHarness("claude", "auth_required");
  for (let tick = 0; tick < 3; tick++) {
    await tickPipelines([], f.h.ports);
    f.advance(60_000);
  }
  const parked = loadPipelines()[0]!;
  expect(parked.state).toBe("needs_decision");
  expect(parked.stateDetail).toContain("Claude work stays on its account");
  expect(parked.stateDetail).toContain("вхід недійсний");
  expect(decisionsFor(parked.id)).toEqual([expect.objectContaining({ accountId: LIMITED_ACCOUNT, problem: "login",
    work: expect.objectContaining({ kind: "stage", attempt: 1 }) })]);

  // A spare account with room appears in the pool: the stage stays parked.
  f.allow([LIMITED_ACCOUNT, SPARE_ACCOUNT]);
  for (let tick = 0; tick < 3; tick++) {
    await tickPipelines([], f.h.ports);
    f.advance(5 * 60_000);
  }
  const still = loadPipelines()[0]!;
  expect(still.state).toBe("needs_decision");
  expect(f.h.spawnInputs.filter(input => input.requestedAccountId === SPARE_ACCOUNT)).toHaveLength(0);
  expect(still.runs[0]!.attempts).toHaveLength(1);
  expect(decisionsFor(still.id)).toHaveLength(1);
});

test("a person's account override still moves a parked Claude stage to the account they chose", async () => {
  const f = await parkedAccountHarness("claude", "auth_required");
  await tickPipelines([], f.h.ports);
  expect(loadPipelines()[0]!.state).toBe("needs_decision");
  f.allow([LIMITED_ACCOUNT, SPARE_ACCOUNT]);
  const lane = loadPipelines()[0]!;
  const stageId = lane.stages[0]!.id;
  const parkedAttempt = lane.runs[0]!.attempts.at(-1)!;
  // The stage's own launch completed before the provider cut it, as a real receipt reads.
  f.h.ports.spawnReceipt = launchId => launchId === parkedAttempt.launchId ? { state: "completed", launchId,
    conversationId: parkedAttempt.conversationId!, sessionId: parkedAttempt.sessionId, transcript: parkedAttempt.agentPath, paneId: null } : null;
  const pinned = await patchPipeline(lane.id, { action: "override-stage", stageId, account: SPARE_ACCOUNT }, f.h.ports);
  expect(pinned.error).toBeUndefined();
  const retried = await patchPipeline(lane.id, { action: "retry-stage", expectedStageId: stageId }, f.h.ports);
  expect(retried.error).toBeUndefined();
  for (let tick = 0; tick < 3; tick++) {
    await tickPipelines([], f.h.ports);
    f.advance(1_000);
  }
  const moved = f.h.spawnInputs.slice(1);
  expect(moved.length).toBeGreaterThan(0);
  expect(moved.at(-1)!.requestedAccountId).toBe(SPARE_ACCOUNT);
});
